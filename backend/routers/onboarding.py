import logging
import os
import re
from typing import Annotated, Literal
from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Request
from pydantic import BaseModel, field_validator

from db import supabase as db
from services.account_state import account_state
from services import analytics, provisioning, subscriptions, telephony, vapi, website_analysis
from services import country_access
from services import regulatory_filing as filing
from services import payment_customer
from services import ireland_pilot
from services import openai_ads
from services import onboarding_lifecycle as lifecycle_ob
from services.ratelimit import limiter
from services.security import validate_public_url, validate_business_instructions, verify_tenant_owner
from db.supabase import run_query

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/onboarding", tags=["onboarding"])

_EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


def _parse_iso(value: str):
    """Parse an ISO timestamp for display. None if unparseable — callers degrade
    to omitting the date rather than failing the email."""
    from datetime import datetime
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except Exception:
        return None


def card_required() -> bool:
    """Whether a signup must supply a card before we provision anything.

    Read live so it can be flipped without a deploy, and OFF by default so the
    backend can ship ahead of the onboarding UI that collects the card: until the
    frontend sends these fields, signups behave exactly as they do today. Turning
    it on is the switch that makes the trial card-required.
    """
    return os.getenv("TRIAL_REQUIRE_CARD", "false").strip().lower() in ("1", "true", "yes", "on")


VALID_INDUSTRIES = {
    "realtor", "clinic", "parliament",
    "plumber", "restaurant", "builder", "dental", "legal", "beauty",
    "automotive", "insurance", "public_office", "courier",
    "fashion_apparel",
    "custom",
}

# Secret/credential fields stripped before returning tenant data over the API.
# Service-role queries return the full row, so this is the last line of defence
# against leaking tokens, refresh tokens, and the raw system prompt.
_SENSITIVE = {
    "twilio_auth_token", "twilio_subaccount_sid",
    "google_refresh_token", "microsoft_refresh_token",
    "hubspot_access_token", "hubspot_refresh_token",
    "square_access_token", "square_refresh_token",
    "vapi_suborg_api_key", "vapi_suborg_id",
    "slack_webhook_url", "last_system_prompt", "custom_prompt_base",
}


def _sanitize_tenant(tenant: dict) -> dict:
    return {k: v for k, v in (tenant or {}).items() if k not in _SENSITIVE}


class ProvisionRequest(BaseModel):
    business_name: str
    industry: str
    owner_name: str = ""
    country: str = "CA"
    website_url: str = ""
    agent_name: str = "Alex"
    voice_gender: str = "female"   # used when agent_name is a custom name
    extra_instructions: str = ""
    business_description: str = ""
    business_subtype: str = ""
    receptionist_tone: str = ""
    operating_priorities: list[str] = []
    email: str = ""
    password: str = ""
    business_phone: str = ""
    # The owner's browser zone (Intl.DateTimeFormat). A hint only: checked against
    # the chosen country by services.business_timezone before it is stored.
    timezone: str = ""
    analysis_token: str = ""
    # Card-required trial. card_setup_token comes from /onboarding/setup-card and
    # carries the Stripe customer id in authenticated encryption — the raw id is
    # never accepted from the client, because this endpoint is unauthenticated.
    plan: str = ""
    card_setup_token: str = ""
    payment_method_id: str = ""
    address: dict | None = None
    billing_name: str = ""
    # Per-attempt idempotency key (W9I-B). Opaque and client-generated: this
    # endpoint is unauthenticated, so there is no server identity to derive one
    # from, and the tenant is now created BEFORE any provider work -- which means
    # a double-clicked form would otherwise mint a second tenant. A retry
    # carrying the same key resumes the same onboarding instead.
    onboarding_key: str = ""

    @field_validator("onboarding_key")
    @classmethod
    def _valid_onboarding_key(cls, v: str) -> str:
        v = (v or "").strip()
        if not v:
            return ""
        # A uuid4 and nothing else. Constrained so the key cannot be used to
        # smuggle arbitrary text into the column, and so a guessable value
        # (a business name, an email) cannot be passed off as a key -- resuming
        # someone else's onboarding must require an unguessable string.
        try:
            import uuid as _uuid
            if str(_uuid.UUID(v, version=4)) != v.lower():
                raise ValueError
        except Exception:
            raise ValueError("onboarding_key must be a uuid4")
        return v.lower()

    @field_validator("country")
    @classmethod
    def _supported_country(cls, v: str) -> str:
        """Refuse an unsupported country HERE, before anything is created.

        The old flow accepted anything and let telephony quietly substitute
        Canada. Validating at the edge means a malformed value never reaches a
        tenant row, a subaccount, or an invoice.
        """
        cc = (v or "").strip().upper()
        if not cc:
            raise ValueError("country is required")
        if cc not in telephony.SUPPORTED_COUNTRIES:
            raise ValueError(f"country {cc} is not supported")
        return cc

    @field_validator("plan")
    @classmethod
    def plan_must_be_valid(cls, v: str) -> str:
        v = (v or "").strip().lower()
        if v and v not in subscriptions.PRICE_IDS:
            raise ValueError(f"plan must be one of {sorted(subscriptions.PRICE_IDS)}")
        return v

    @field_validator("industry")
    @classmethod
    def industry_must_be_valid(cls, v: str) -> str:
        if v not in VALID_INDUSTRIES:
            raise ValueError(f"industry must be one of {sorted(VALID_INDUSTRIES)}")
        return v

    @field_validator("business_name")
    @classmethod
    def business_name_not_empty(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("business_name cannot be empty")
        return v.strip()


class AnalyzeWebsiteRequest(BaseModel):
    website_url: str
    email: str = ""


@router.post("/analyze-website")
@limiter.limit("10/hour")
async def analyze_website(request: Request, body: AnalyzeWebsiteRequest):
    """Scrape + classify a business website so the UI can demonstrate value
    before provisioning. Returns detected fields + an analysis_token that the
    /provision call reuses to avoid scraping twice."""
    url = body.website_url.strip()
    if url and not url.startswith(("http://", "https://")):
        url = f"https://{url}"
    try:
        validate_public_url(url)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=400, detail="Please enter a valid website URL")

    try:
        result = await website_analysis.analyze_website(url)
    except Exception as e:
        logger.error("analyze-website failed for %s: %s", url, e)
        raise HTTPException(status_code=502, detail="We couldn't analyse that website. You can continue and fill in the details manually.")

    result["website_url"] = url

    analytics.capture(
        body.email or url,
        "website_analysis_succeeded" if result.get("scrape_ok") else "website_analysis_failed",
        {
            "industry_detected": result.get("industry"),
            "services_count": len(result.get("services") or []),
            "faq_count": result.get("faq_count", 0),
            "scrape_ok": result.get("scrape_ok"),
        },
    )
    return result


class SetupCardRequest(BaseModel):
    plan: str
    email: str = ""
    business_name: str = ""
    # W9I-H.0.2: both are REQUIRED to answer "may this signup pay us?" before
    # Stripe is touched, and to bind the Customer to one signup attempt. The
    # country is never inferred -- not from IP, not from the email domain, not
    # from Stripe -- because a guess here creates billing state for a business we
    # may be about to refuse.
    country: str = "CA"
    onboarding_key: str = ""

    @field_validator("onboarding_key")
    @classmethod
    def _setup_key_is_uuid4(cls, v: str) -> str:
        v = (v or "").strip()
        if not v:
            return ""
        try:
            import uuid as _uuid
            if str(_uuid.UUID(v, version=4)) != v.lower():
                raise ValueError
        except Exception:
            raise ValueError("onboarding_key must be a uuid4")
        return v.lower()

    @field_validator("country")
    @classmethod
    def _setup_country(cls, v: str) -> str:
        v = (v or "").strip().upper()
        if v not in telephony.SUPPORTED_COUNTRIES:
            raise ValueError(f"country must be one of {sorted(telephony.SUPPORTED_COUNTRIES)}")
        return v

    @field_validator("plan")
    @classmethod
    def plan_must_be_valid(cls, v: str) -> str:
        v = (v or "").strip().lower()
        if v not in subscriptions.PRICE_IDS:
            raise ValueError(f"plan must be one of {sorted(subscriptions.PRICE_IDS)}")
        return v


@router.post("/setup-card")
@limiter.limit("10/hour")
async def setup_card(request: Request, body: SetupCardRequest):
    """Create a Stripe Customer + SetupIntent so the signup can enter a card
    BEFORE we provision anything. No charge is made here — the card is validated
    and stored, then billed only when the 7-day trial ends.

    ABUSE: this is a public endpoint that mints SetupIntents, which is a known
    card-testing vector — an attacker can drive confirmations against it to check
    stolen card numbers. Three things hold it down:
      * the IP rate limit above,
      * a valid plan + a plausible email, so it is not a bare oracle,
      * Stripe Radar's card-testing rules, which must be enabled in the Dashboard
        (see docs/stripe-go-live.md) — they are what actually blocks a distributed
        attempt, since rate limiting alone only slows a single source.
    """
    import stripe

    email = (body.email or "").strip()
    if email and not _EMAIL_RE.match(email):
        raise HTTPException(status_code=400, detail="Please enter a valid email address")

    # ── COUNTRY ACCESS, BEFORE ANY STRIPE MUTATION ────────────────────────
    # W9I-H.0.1 put this ahead of the card requirement in /provision; this is the
    # other half. Without it a business in a country we do not serve got a Stripe
    # Customer and a SetupIntent created for them, and only learned at the next
    # step that we could not sell to them. Nothing is created for a signup we are
    # about to refuse, and the refusal is the same one /provision gives.
    access = await country_access.decide(
        iso_country=body.country, onboarding_key=body.onboarding_key)
    if access["access"] != country_access.ALLOWED:
        raise HTTPException(
            status_code=503,
            detail={"status": "country_onboarding_not_open",
                    "country": body.country,
                    "message": "We are not yet accepting online signups for this "
                               "country. Please contact us and we will set your "
                               "account up directly."})
    # The Ireland pilot grant is NOT consumed here. It is spent only once a
    # durable tenant exists, so a customer who abandons at the card step keeps
    # their invitation.

    if not body.onboarding_key:
        # Without it there is no identity to bind a Customer to, and every call
        # would create another -- the defect this gate closes.
        raise HTTPException(status_code=400,
                            detail="Your signup session expired. Please reload and try again.")

    key = os.getenv("STRIPE_SECRET_KEY", "")
    if not key:
        logger.error("setup-card: STRIPE_SECRET_KEY not configured")
        raise HTTPException(status_code=503, detail="Payments are not available right now")
    stripe.api_key = key

    # ── ONE CUSTOMER PER SIGNUP, decided durably before Stripe is called ───
    resolved = await payment_customer.ensure_customer(
        onboarding_key=body.onboarding_key, iso_country=body.country,
        email=email, business_name=body.business_name.strip(), plan=body.plan)
    if resolved["status"] != payment_customer.OK or not resolved["customer_id"]:
        # Reconciliation, an in-flight attempt, or an integrity problem. None of
        # them is a reason to create a second Customer, and none of them is
        # explained to the caller.
        logger.error("setup-card: could not resolve a payment customer (%s)",
                     resolved["status"])
        raise HTTPException(
            status_code=503,
            detail="We couldn't start the payment step. Please try again shortly.")
    customer_id = resolved["customer_id"]

    # A FRESH SetupIntent per call, always on the canonical Customer. The
    # frontend re-runs this endpoint on mount and on "Try again", and a reused
    # intent may already be consumed or cancelled -- which is why intents are
    # disposable here and the Customer is not. Many intents are harmless; many
    # Customers are duplicate billing identities.
    try:
        si = stripe.SetupIntent.create(
            customer=customer_id,
            payment_method_types=["card"],
            # The card is charged later, with nobody at the keyboard, so the
            # mandate has to be set up for off-session use now.
            usage="off_session",
            metadata={"signup_plan": body.plan, "source": "onboarding",
                      payment_customer.METADATA_KEY: body.onboarding_key},
        )
    except Exception as e:
        logger.error("setup-card: SetupIntent failed (plan=%s): %s", body.plan, e)
        raise HTTPException(status_code=502, detail="We couldn't start the payment step. Please try again.")

    analytics.capture(email or customer_id, "card_setup_started", {"plan": body.plan})

    return {
        "client_secret":    si.client_secret,
        "card_setup_token": subscriptions.issue_card_setup_token(customer_id),
    }


@router.post("/provision")
@limiter.limit("3/hour")
async def provision(request: Request, body: ProvisionRequest, background_tasks: BackgroundTasks = None):
    # FastAPI injects the real BackgroundTasks by type in production; the default
    # keeps direct callers (tests) working, and the scheduling below is guarded.
    import time
    # Reject prompt-injection / unsafe-use directives in tenant free-text before they
    # ever reach the assistant's system prompt.
    validate_business_instructions(body.extra_instructions, field="extra instructions")
    validate_business_instructions(body.business_description, field="business description")

    # ── COUNTRY ACCESS, BEFORE ANYTHING IS ASKED OF THE CUSTOMER ──────────
    # Availability is knowable from the country and the onboarding key alone, so
    # it is decided first. Live proof in W9I-H.0 found the card requirement being
    # enforced ahead of it: a business in a country we do not serve was told to
    # enter payment details and only then learned we could not sell to them, and
    # an authorized Irish pilot had to complete card setup before their grant was
    # even consulted.
    #
    # Deciding here changes ONLY the order. Every requirement below still applies
    # in full -- Ireland does not become cardless by being refused earlier -- and
    # nothing is consumed by asking: the pilot grant is spent later, once a
    # durable tenant exists, so a customer who abandons at the card step has not
    # burned their invitation on a question.
    access = await country_access.decide(
        iso_country=body.country, onboarding_key=body.onboarding_key)
    if access["access"] != country_access.ALLOWED:
        raise HTTPException(
            status_code=503,
            detail={"status": "country_onboarding_not_open",
                    "country": body.country,
                    "message": "We are not yet accepting online signups for this "
                               "country. Please contact us and we will set your "
                               "account up directly."})
    pilot_grant = access["pilot_grant"]
    if pilot_grant:
        logger.warning("Ireland pilot signup authorized (%s)", access["reason"])

    # Resolve the card BEFORE provisioning. Everything below buys a real phone
    # number and creates a Vapi assistant, so a bad payment session must fail here
    # rather than after we have spent money on the tenant.
    stripe_customer_id = ""
    if body.card_setup_token:
        try:
            stripe_customer_id = subscriptions.read_card_setup_token(body.card_setup_token)
        except Exception as e:
            logger.warning("provision: rejected card setup token (%s)", e)
            raise HTTPException(
                status_code=400,
                detail="Your payment session expired. Please re-enter your card details.",
            )
        # ── THE SERVER'S OWN RECORD WINS (W9I-H.0.2) ──────────────────────
        # The token is authenticated, so its contents are ours -- but it is held
        # by the browser, and the Customer it names is a billing identity. The
        # onboarding key is already trusted (it claims and resumes the tenant),
        # so the Customer is resolved from the payment session instead and the
        # token's value is only allowed to agree with it.
        if body.onboarding_key:
            bound = await payment_customer.resolve_for_tenant(body.onboarding_key)
            if bound and bound != stripe_customer_id:
                logger.error("provision: card setup token names a Customer this "
                             "signup is not bound to -- refusing")
                raise HTTPException(
                    status_code=400,
                    detail="Your payment session expired. Please re-enter your card details.")
            if bound:
                stripe_customer_id = bound

    has_card = bool(stripe_customer_id and body.payment_method_id and body.plan)
    if card_required() and not has_card:
        raise HTTPException(
            status_code=400,
            detail="A plan and payment method are required to start your free trial",
        )

    # Ireland is a normal supported onboarding country. Country access was
    # decided at the top of this function, before anything was asked of the
    # customer; what remains below is the ordinary flow, and the regulated
    # diversion inside provision_tenant is what keeps an Irish signup from
    # reaching telephony. The trial is started further down ONLY for countries
    # that leave here with a working line -- see the regulated exit below.
    _started = time.monotonic()
    try:
        provision_data = body.model_dump(exclude={
            "email", "password",
            # Billing inputs are consumed here, not by the provisioner, and must
            # never end up on the tenant row.
            "plan", "card_setup_token", "payment_method_id", "address", "billing_name",
        })
        # onboarding_key stays IN the payload: the provisioner needs it to claim
        # or resume the tenant. It is written to the tenant row and nowhere else.
        result = await provisioning.provision_tenant(provision_data)
        _duration_ms = int((time.monotonic() - _started) * 1000)
        logger.info("Provisioned tenant %s (%s) in %dms", result.get("tenant_id"), body.business_name, _duration_ms)

        distinct_id = result.get("tenant_id", "")
        if body.email and body.password:
            try:
                user_id = await db.create_auth_user(body.email, body.password, result["tenant_id"])
                # Default email call-summaries ON, sent to the owner's account email
                # (matches the marketing promise; tenant can change/disable in Settings).
                # The account email is the DEFAULT suggestion, not a decision.
                # It is written so a tenant who never reaches the notification
                # step still receives summaries exactly as before; the step then
                # asks, and notification_prefs_set_at records that they answered.
                # Changing the account email later must not rewrite an explicit
                # notification address -- see update_settings.
                await db.update_tenant(result["tenant_id"], {
                    "user_id":             user_id,
                    "email":               body.email,
                    "notification_email":  body.email,
                    "email_enabled":       True,
                })
                logger.info("Created auth user for tenant %s", result["tenant_id"])
                distinct_id = user_id
            except Exception as e:
                logger.error("Auth user creation failed for tenant %s: %s", result.get("tenant_id"), e)

        # ── REGULATED COUNTRIES EXIT HERE (W9I-G Stage I) ─────────────────
        # A tenant whose country needs regulatory clearance has an account and an
        # owner login -- created just above, because the verification flow is
        # authenticated and cannot start without one -- but NO phone number and no
        # working line. Everything below this point assumes both.
        #
        # Running it anyway did two wrong things. It started the 7-day Stripe
        # trial at signup, when the authoritative Ireland policy says the trial
        # begins only once an approved permanent +353 is ACTIVE: the customer
        # would have been billed while waiting on a regulator, for a line that
        # does not exist yet. And it sent the "your number is ready" welcome
        # email with phone_number="" -- an empty number, presented as theirs.
        #
        # Not reachable today only because the IE refusal above returns 503 while
        # the public flag is off. That makes this latent, not harmless: it becomes
        # live the moment the flag is turned on, which is exactly when nobody
        # would be looking for it.
        #
        # W9I-G's activation path starts the trial and sends the Irish activation
        # email, together, after the number is genuinely live.
        if str(result.get("onboarding_state") or "") == lifecycle_ob.REGULATORY_REQUIRED:
            # The grant is spent HERE, once a durable tenant exists -- not at the
            # gate. Consuming earlier would let a transient provisioning failure
            # burn the invitation and brick the pilot; consuming later would
            # leave it reusable after a tenant already owns the key.
            if pilot_grant:
                spent = await ireland_pilot.consume(
                    onboarding_key=body.onboarding_key,
                    tenant_id=str(result.get("tenant_id") or ""))
                if not spent["ok"]:
                    logger.error("Ireland pilot grant did not converge for tenant "
                                 "%s: %s", result.get("tenant_id"), spent.get("reason"))
            # ── THE BILLING HAND-OFF, WHICH THIS EXIT USED TO DROP ────────
            # The customer completed the payment step: a Stripe Customer was
            # created and positively adopted into the payment session. But the
            # only writer of tenants.stripe_customer_id is
            # create_trial_subscription, which this exit deliberately skips --
            # and `plan` is excluded from provision_data, so the selection
            # reached nothing durable either.
            #
            # Weeks later, permanent_activation._ensure_trial reads both off the
            # tenant, finds neither, and returns BILLING_SETUP_REQUIRED --
            # leaving a customer who paid with a live number, no trial, and no
            # activation email. Recorded here instead.
            #
            # This creates NO Stripe object: the Customer already exists, the
            # plan is already server-validated, and the subscription and trial
            # still begin only at permanent activation.
            _billing: dict = {}
            if stripe_customer_id:
                _billing["stripe_customer_id"] = stripe_customer_id
            if body.plan:
                _billing["subscription_plan"] = body.plan
            if _billing:
                try:
                    await db.update_tenant(result["tenant_id"], _billing)
                except Exception as e:
                    # The tenant and the payment session both exist and the
                    # Customer is recoverable from the session, so this is
                    # reported rather than allowed to fail a signup that
                    # otherwise succeeded.
                    logger.error("Regulated signup for tenant %s: could not "
                                 "persist the billing hand-off: %s",
                                 result.get("tenant_id"), e)
            logger.info(
                "Regulated signup for tenant %s: billing identity recorded; "
                "skipping trial start and welcome email until the permanent "
                "number is active",
                result.get("tenant_id"))
            analytics.capture(distinct_id, "tenant_created", {
                "tenant_id": result.get("tenant_id"),
                "business_name": body.business_name,
                "industry": body.industry,
                "country": body.country,
            })
            analytics.capture(distinct_id, "regulatory_clearance_required", {
                "tenant_id": result.get("tenant_id"), "country": body.country,
            })
            return result

        # Start the trial subscription LAST, once the line actually exists. Doing
        # it here rather than before provisioning means a provisioning failure can
        # never leave a subscription attached to a tenant that does not work.
        #
        # Non-fatal by design: the tenant has a working AI receptionist at this
        # point, so a Stripe outage must not fail the signup. They fall back to
        # the card-free derived trial (services/trial) and keep a live line; the
        # error below is the signal to reconcile them.
        trial_sub: dict = {}
        if has_card:
            trial_sub = await subscriptions.create_trial_subscription(
                tenant_id=result["tenant_id"],
                plan=body.plan,
                customer_id=stripe_customer_id,
                payment_method_id=body.payment_method_id,
                email=body.email,
                business_name=body.billing_name.strip() or body.business_name,
                address=subscriptions.clean_address(body.address),
            )
            if trial_sub.get("ok"):
                analytics.capture(distinct_id, "trial_started", {
                    "tenant_id": result.get("tenant_id"),
                    "plan": body.plan,
                    "trial_ends_at": trial_sub.get("trial_ends_at"),
                })
                # OpenAI/ChatGPT Ads server-side conversion (Conversions API).
                # event_id = tenant id so it de-duplicates with the browser pixel's
                # trial_started for the same signup. Runs after the response, so it
                # never adds latency to provisioning; no-ops without a key.
                if background_tasks is not None:
                    background_tasks.add_task(
                        openai_ads.send_conversion,
                        "trial_started",
                        event_id=str(result.get("tenant_id") or ""),
                        data={"type": "plan_enrollment", "plan_id": body.plan},
                    )
            else:
                logger.error(
                    "TRIAL SUBSCRIPTION FAILED for tenant %s (plan=%s, customer=%s, error=%s) "
                    "— tenant is live on the card-free fallback trial and needs reconciling",
                    result.get("tenant_id"), body.plan, stripe_customer_id, trial_sub.get("error"),
                )
                analytics.capture(distinct_id, "trial_subscription_failed", {
                    "tenant_id": result.get("tenant_id"),
                    "plan": body.plan,
                    "error": trial_sub.get("error"),
                })

        if body.email and body.password:
            # Welcome email — non-fatal; the tenant is already provisioned.
            # Carries the trial billing summary when a card was taken, so the
            # tenant has the plan, date and amount in writing from minute one
            # rather than first hearing about money on day 3. Stripe raises a
            # $0.00 invoice for the trial period but never emails it.
            try:
                from services.email import send_welcome_email
                _trial_ends = ""
                if trial_sub.get("ok") and trial_sub.get("trial_ends_at"):
                    _dt = _parse_iso(trial_sub["trial_ends_at"])
                    _trial_ends = _dt.strftime("%B %-d, %Y") if _dt else ""
                _list_price = subscriptions.PLAN_LIST_PRICES.get(body.plan)
                await send_welcome_email(
                    to=body.email,
                    business_name=body.business_name,
                    tenant_id=result["tenant_id"],
                    phone_number=result.get("phone_number", ""),
                    plan_name=(body.plan or "").title(),
                    trial_ends_at=_trial_ends,
                    amount_text=f"${_list_price} + tax" if _list_price else "",
                )
            except Exception as e:
                logger.error("Welcome email failed for tenant %s: %s", result.get("tenant_id"), e)

        # PRIVACY: business metadata only — no phone numbers, no credentials
        common = {
            "tenant_id": result.get("tenant_id"),
            "business_name": body.business_name,
            "industry": body.industry,
            "country": body.country,
        }
        analytics.capture(distinct_id, "tenant_created", common)
        analytics.capture(distinct_id, "phone_number_provisioned", {"tenant_id": result.get("tenant_id")})
        analytics.capture(distinct_id, "provision_succeeded", {**common, "duration_ms": _duration_ms})
        if body.email:
            analytics.capture(distinct_id, "signup_completed", common)

        # Let the success screen state the exact charge date without a second
        # round-trip. Absent when the tenant fell back to the card-free trial.
        if trial_sub.get("ok"):
            result["trial"] = {
                "plan":          trial_sub.get("plan"),
                "status":        trial_sub.get("status"),
                "trial_ends_at": trial_sub.get("trial_ends_at"),
            }

        # Tells the browser a trial is running on a live line, whichever kind, so
        # the Google Ads conversion can count both. Anything short of a successful
        # Stripe trial leaves the tenant on the card-free one (services/trial).
        if result.get("phone_number"):
            result["trial_activation"] = "card" if trial_sub.get("ok") else "fallback"

        return result
    except HTTPException as e:
        if e.status_code >= 500:
            await _alert_signup_failure(body, e.status_code, e.detail)
        raise
    except Exception as e:
        logger.error("Unexpected error provisioning '%s': %s", body.business_name, e)
        await _alert_signup_failure(body, 500, f"{type(e).__name__}: {e}")
        raise HTTPException(status_code=500, detail="Provisioning failed unexpectedly")


async def _alert_signup_failure(body, status_code: int, detail) -> None:
    """Email the founder about a server-side signup failure. Never raises.

    4xx are the customer's to fix (bad card, country already set) and are not
    sent. Runs Resend's sync client off the event loop, and is bounded so a slow
    email provider cannot hold up the error response the customer is waiting on.
    """
    import asyncio
    from services.email import send_signup_failure_alert_email
    try:
        await asyncio.wait_for(asyncio.to_thread(
            send_signup_failure_alert_email,
            business_name=body.business_name, country=body.country or "",
            industry=body.industry, website_url=body.website_url or "",
            status_code=status_code, detail=str(detail)), timeout=10)
    except Exception as e:
        logger.error("Signup-failure alert could not be sent: %s", e)


class SettingsUpdateRequest(BaseModel):
    notification_email:   str | None = None
    email_enabled:        bool | None = None
    sms_enabled:          bool | None = None
    whatsapp_enabled:     bool | None = None
    business_phone:       str | None = None
    sms_alert_number:     str | None = None
    whatsapp_alert_number: str | None = None
    business_hours_start: int | None = None
    business_hours_end:   int | None = None
    business_days:        list[int] | None = None
    break_start:          int | None = None
    break_end:            int | None = None
    booking_instructions: str | None = None
    auto_recrawl_enabled: bool | None = None
    slot_capacity:        int | None = None
    # Owner operating layer (editable business profile + instructions).
    extra_instructions:   str | None = None
    business_subtype:     str | None = None
    receptionist_tone:    str | None = None
    operating_priorities: list[str] | None = None

    @field_validator("slot_capacity")
    @classmethod
    def _valid_capacity(cls, v: int | None) -> int | None:
        if v is None:
            return None
        if v < 1 or v > 50:
            raise ValueError("slot_capacity must be between 1 and 50")
        return v

    @field_validator("business_phone", "sms_alert_number",
                     "whatsapp_alert_number")
    @classmethod
    def _clean_phone(cls, v: str | None) -> str | None:
        # Permissive: allow +, digits, spaces, dashes, parentheses. Empty -> null
        # so the tenant can clear it. Reject anything obviously not a phone number.
        if v is None:
            return None
        v = v.strip()
        if v == "":
            return None
        if len(v) > 32 or not re.fullmatch(r"[+]?[0-9 ()\-.]{6,32}", v):
            raise ValueError("Enter a valid phone number")
        # Store E.164 so SMS/WhatsApp sends work (formatting breaks 'whatsapp:<num>').
        normalized = telephony.normalize_phone(v)
        # The NORMALISED value is what gets stored and dialled, so it is what has
        # to be valid. The permissive pattern above only says the input LOOKED
        # like a phone number; plenty of strings pass it and are not one.
        #
        # telephony.is_e164 rather than a regex here: migration 037's CHECK
        # encodes the same rule, and a restated pattern is precisely how the two
        # drift into the API accepting what the database rejects.
        if not telephony.is_e164(normalized):
            raise ValueError("Enter a valid phone number, including country code")
        return normalized


@router.get("/notification-options/{tenant_id}")
async def notification_options(
    tenant_id: str,
    authorization: Annotated[str | None, Header()] = None,
):
    """Which call-summary channels this tenant may choose, and what they chose.

    The ONE source both onboarding and Settings render from, so neither can
    offer a channel the backend cannot deliver. Tenant-authenticated and
    tenant-scoped like every other settings read.

    Destinations are returned because the owner is editing their own; they are
    masked in logs, never in this response.
    """
    await verify_tenant_owner(tenant_id, authorization)
    from services import notification_channels as nch
    try:
        tenant = await db.get_tenant_by_id(tenant_id)
    except Exception:
        tenant = None
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")

    eligible = await nch.eligible_channels(tenant)
    prefs = nch.preferences(tenant)
    return {
        "channels": {
            name: {
                "available": eligible[name]["eligible"],
                "enabled": prefs["channels"][name]["enabled"],
                "destination": prefs["channels"][name]["destination"],
            } for name in nch.CHANNELS
        },
        "dashboard_only": prefs["dashboard_only"],
        # The UI prefills Email with this when the tenant selects Email. It is a
        # convenience, never a rule: nothing is sent anywhere until they save.
        "suggested_email": str(tenant.get("email") or ""),
        # Lets the UI ask a legacy tenant to confirm rather than silently
        # presenting defaults as if they had chosen them.
        "explicitly_set": prefs["semantics"] == "explicit",
    }


@router.patch("/settings/{tenant_id}")
async def update_settings(
    tenant_id: str,
    body: SettingsUpdateRequest,
    authorization: Annotated[str | None, Header()] = None,
):
    await verify_tenant_owner(tenant_id, authorization)
    # exclude_unset (not exclude_none) so callers can explicitly clear a field by
    # sending null — needed to remove the daily break (break_start/break_end = null).
    update_data = body.model_dump(exclude_unset=True)
    if not update_data:
        raise HTTPException(status_code=400, detail="No fields provided")

    # ── CALL-SUMMARY PREFERENCES (W9I notification workstream) ────────────
    # The timestamp is SERVER-CONTROLLED and one-way. A client cannot forge it,
    # choose it, or clear it to fall back into legacy semantics: it is not on
    # the request model at all, so there is nothing to strip.
    from services import notification_channels as nch
    _PREF_FIELDS = {"email_enabled", "sms_enabled", "whatsapp_enabled",
                    "notification_email", "sms_alert_number",
                    "whatsapp_alert_number"}
    _touches_prefs = bool(_PREF_FIELDS & update_data.keys())
    if _touches_prefs:
        try:
            _current = await db.get_tenant_by_id(tenant_id)
        except Exception:
            _current = None
        # Validated server-side against the MERGED result, so enabling a channel
        # in one request and its destination in another cannot slip through.
        try:
            nch.validate_explicit(update_data, current=_current or {})
            # Capability is enforced HERE, not only in the picker. The API is
            # reachable directly, and a channel that cannot deliver must not be
            # storable however the request was crafted.
            await nch.validate_capability(update_data, current=_current or {},
                                          tenant=_current or {"id": tenant_id})
        except nch.PreferenceError as e:
            raise HTTPException(status_code=400, detail=str(e))
        # The first successful explicit save leaves legacy semantics for good.
        if not (_current or {}).get("notification_prefs_set_at"):
            from datetime import datetime as _dt, timezone as _tz
            update_data["notification_prefs_set_at"] = \
                _dt.now(_tz.utc).isoformat()
    # Owner-supplied free text is injected into the prompt — validate for
    # prompt-injection / unsafe-use before it can reach the assistant.
    if update_data.get("booking_instructions"):
        validate_business_instructions(update_data["booking_instructions"], field="booking instructions")
    if update_data.get("extra_instructions"):
        validate_business_instructions(update_data["extra_instructions"], field="business instructions")

    try:
        updated = await db.update_tenant(tenant_id, update_data)
    except Exception as e:
        logger.error("Settings update failed for tenant %s: %s", tenant_id, e)
        raise HTTPException(status_code=500, detail="Settings update failed")

    # Rebuild + push the prompt when an owner-operating-layer field changed.
    # Non-fatal: the settings save itself already succeeded.
    _PROMPT_FIELDS = {"extra_instructions", "business_subtype", "receptionist_tone", "operating_priorities"}
    if _PROMPT_FIELDS & update_data.keys() and updated and updated.get("vapi_assistant_id"):
        try:
            from services.provisioning import rebuild_and_push_system_prompt
            await rebuild_and_push_system_prompt(updated)
        except Exception as e:
            logger.warning("Prompt rebuild after settings update failed for tenant %s (non-fatal): %s", tenant_id, e)

    return _sanitize_tenant(updated)


@router.get("/setup-state/{tenant_id}")
async def setup_state(
    tenant_id: str,
    authorization: Annotated[str | None, Header()] = None,
):
    """Where this tenant is in setup, and what to show them. Read-only.

    ONE AUTHORITY FOR THE WIZARD. Onboarding now spans account creation,
    payment, a regulatory review that takes days, an OAuth round trip and phone
    provisioning. The stage cannot live in React state that a refresh discards,
    and it must not be re-derived by the browser from scattered fields -- two
    derivations drift, and the one in the browser is the one that lies.

    Every value here is read from durable state the backend already keeps:
    the tenant row, the regulatory profiles and the canonical phone rows.
    Nothing is inferred from a country.
    """
    await verify_tenant_owner(tenant_id, authorization)
    try:
        tenant = await db.get_tenant_by_id(tenant_id)
    except Exception as e:
        logger.error("setup-state: tenant lookup failed for %s: %s", tenant_id, e)
        raise HTTPException(status_code=500, detail="Could not read your setup state")
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")

    from db import phone_numbers as db_phones
    from db import regulatory as db_reg
    from services import notification_channels as nch
    from services import phone_lifecycle as pl
    from services import regulatory_state as st
    from services import trial as trial_svc

    country = str(tenant.get("business_country_code") or "").strip().upper()
    needs_reg = lifecycle_ob.needs_regulatory_clearance(country)

    # ── the regulatory step ───────────────────────────────────────────────
    reg_state, reg_done, reg_blocked = "", not needs_reg, False
    if needs_reg:
        profiles = [p for p in await db_reg.list_profiles(tenant_id)
                    if str(p.get("iso_country") or "").upper() == country]
        states = {str(p.get("state") or "") for p in profiles}
        reg_state = sorted(states)[0] if states else st.NOT_STARTED
        # "Done" means the customer has nothing left to do right now -- filed and
        # being reviewed counts, because waiting is not a task.
        reg_done = bool(states & {st.PENDING_REVIEW, st.APPROVED,
                                  st.NUMBER_PROVISIONING, st.ACTIVE})
        reg_blocked = bool(states & {st.MORE_INFORMATION_REQUIRED, st.REJECTED})

    # ── the booking integration ───────────────────────────────────────────
    integration_connected = any(bool(str(tenant.get(f) or "").strip()) for f in
                                ("google_refresh_token", "microsoft_refresh_token",
                                 "square_access_token"))

    # ── notification preferences ──────────────────────────────────────────
    notifications_set = bool(tenant.get("notification_prefs_set_at"))
    # Answered-but-declined. Read HERE and nowhere in the dispatcher: declining
    # records an onboarding fact, never a delivery one.
    booking_skipped = bool(tenant.get("booking_setup_skipped_at"))
    notifications_deferred = bool(tenant.get("notification_prefs_deferred_at"))

    # ── the phone ─────────────────────────────────────────────────────────
    rows = await db_phones.list_for_tenant(tenant_id)
    permanent = next((r for r in rows if r.get("purpose") == pl.PURPOSE_PERMANENT
                      and r.get("status") == pl.STATUS_ACTIVE), None)
    temporary = next((r for r in rows if r.get("purpose") == pl.PURPOSE_TEMPORARY
                      and r.get("status") == pl.STATUS_ACTIVE), None)

    ts = trial_svc.trial_status(tenant)
    return {
        "tenant_id": tenant_id,
        "needs_regulatory_verification": needs_reg,
        "regulatory": {"done": reg_done, "blocked": reg_blocked,
                       "customer_status": filing.customer_status(
                           next((p for p in (await db_reg.list_profiles(tenant_id))
                                 if str(p.get("iso_country") or "").upper() == country),
                                None)) if needs_reg else None},
        "integration_connected": integration_connected,
        "notifications_set": notifications_set,
        "booking_skipped": booking_skipped,
        "notifications_deferred": notifications_deferred,
        "phone": {
            # The permanent number is theirs. The temporary one is explicitly
            # labelled so no surface can present it as their business number.
            "permanent": permanent.get("e164") if permanent else None,
            "temporary_test": temporary.get("e164") if temporary else None,
        },
        "trial": {"started": bool(tenant.get("stripe_trial_ends_at")),
                  "ends_at": tenant.get("stripe_trial_ends_at"),
                  "pending_activation": ts.get("trial_pending_activation", False)},
        # The stage the wizard should show. Computed HERE so the browser never
        # has to re-derive it from the pieces above.
        "next_stage": _next_setup_stage(
            needs_reg=needs_reg, reg_done=reg_done, reg_blocked=reg_blocked,
            integration_connected=integration_connected,
            notifications_set=notifications_set,
            booking_skipped=booking_skipped,
            notifications_deferred=notifications_deferred,
            permanent=bool(permanent), temporary=bool(temporary)),
    }


def _next_setup_stage(*, needs_reg: bool, reg_done: bool, reg_blocked: bool,
                      integration_connected: bool, notifications_set: bool,
                      permanent: bool, temporary: bool,
                      booking_skipped: bool = False,
                      notifications_deferred: bool = False) -> str:
    """The one place that decides where a resuming customer belongs.

    Ordered by what blocks them, not by how they arrived: a live number ends
    setup whatever else is unfinished, and a filing needing correction outranks
    everything else, because a regulator is waiting on the customer and nothing
    downstream can succeed while it waits.

    WHY THE FIRST FILING COMES LAST
    Regulatory verification asks for a CRO number, a named representative and a
    registered address -- the only step a customer cannot complete from memory,
    and the one they are most likely to abandon. Asked first, it stood between a
    paying customer and every part of setup they COULD finish, and any tenant
    parked on it had configured nothing. Asked after the calendar and
    notification steps, it is the last thing before provisioning, so the filing
    still precedes the number it authorises -- which is the only ordering
    constraint that is actually regulatory.

    A filing already BLOCKED is different, and still runs first: that is not a
    step the customer has yet to reach, it is a correction a regulator has
    asked for, and delaying it delays their number.

    A STEP IS DONE WHEN IT HAS BEEN ANSWERED, NOT ONLY WHEN IT SUCCEEDED.
    "No integration token" and "no notification preference" are absences, and an
    absence cannot say whether the customer was never offered the step or was
    offered it and declined. Reading only the positive signal sent someone who
    skipped the calendar straight back to it on every refresh -- and someone who
    skipped AND deferred back two steps.

    Positive state still wins on its own: a connected integration completes the
    calendar step whatever the skip stamp holds, and explicit preferences
    complete notifications whatever the defer stamp holds. Nothing is ever
    unwound, so the two writes cannot race.
    """
    if permanent:
        return "ready"
    if needs_reg and reg_blocked:
        return "verification"
    if not (integration_connected or booking_skipped):
        return "calendar"
    if not (notifications_set or notifications_deferred):
        return "notifications"
    if needs_reg and not reg_done:
        return "verification"
    if temporary:
        return "ready"
    return "final_setup"


#: The onboarding steps a customer may explicitly decline, and the column that
#: records each. Server-owned: the browser names an ACTION, never a value and
#: never a time.
_DECLINABLE_STEPS = {
    "booking": "booking_setup_skipped_at",
    "notifications": "notification_prefs_deferred_at",
}


@router.post("/decline-step/{tenant_id}/{step}")
async def decline_setup_step(
    tenant_id: str,
    step: str,
    authorization: Annotated[str | None, Header()] = None,
):
    """Record that the customer explicitly declined an optional setup step.

    "Skip for now" and "I'll decide later" are real answers. Until this existed
    they lived only in React state, so a refresh asked again -- forever.

    WHAT THIS IS NOT. Declining the notification step does not set preferences,
    enable a channel, choose Dashboard-only, or move the tenant out of legacy
    dispatch semantics. It writes one timestamp in its own column, which the
    notification dispatcher never reads. Declining booking setup does not mean
    an integration failed or was unavailable.

    Idempotent and monotonic: the stamp is written only when absent, so a
    repeated click changes nothing and cannot move the time. Nothing clears it
    either -- a customer who later connects a calendar is complete because the
    TOKEN exists, not because the stamp was unwound.
    """
    await verify_tenant_owner(tenant_id, authorization)
    column = _DECLINABLE_STEPS.get(step)
    if not column:
        raise HTTPException(status_code=404, detail="Unknown setup step")

    from datetime import datetime as _dt, timezone as _tz
    try:
        # Compare-and-set on NULL: the first answer is the one kept, and a double
        # click is inert rather than a second write.
        (await run_query(db.get_client().table("tenants")
         .update({column: _dt.now(_tz.utc).isoformat()})
         .eq("id", tenant_id).is_(column, "null")))
    except Exception as e:
        logger.error("decline-step: could not record %s for tenant %s: %s",
                     step, tenant_id, type(e).__name__)
        raise HTTPException(status_code=500,
                            detail="We couldn't save that. Please try again.")
    # The resolver decides where they go next, not the browser.
    return await setup_state(tenant_id, authorization)


@router.post("/finalize/{tenant_id}")
async def finalize_setup(
    tenant_id: str,
    authorization: Annotated[str | None, Header()] = None,
):
    """Ask the lifecycle to take this tenant as far as it safely can.

    A WAKE-UP, NOT A COMMAND. It invokes the existing autonomous lifecycle and
    decides nothing itself: whether the customer ends up with a permanent
    number or a temporary test line depends on what the PROVIDER says about
    their filing, read fresh inside advance(). The browser cannot choose, and
    neither can this endpoint.

    Idempotent -- advance() converges, so a double click, a refresh or a retry
    costs one provider read and changes nothing twice.
    """
    await verify_tenant_owner(tenant_id, authorization)
    from services import ireland_lifecycle
    await ireland_lifecycle.wake(tenant_id, source="onboarding")
    # Never return the lifecycle's internal outcome: it names provider states and
    # internal steps. The customer gets the same setup view as any other refresh.
    return await setup_state(tenant_id, authorization)


@router.get("/status/{tenant_id}")
async def onboarding_status(tenant_id: str, authorization: Annotated[str | None, Header()] = None):
    await verify_tenant_owner(tenant_id, authorization)
    try:
        tenant = await db.get_tenant_by_id(tenant_id)
    except Exception as e:
        logger.error("Tenant lookup failed for %s: %s", tenant_id, e)
        raise HTTPException(status_code=500, detail="Tenant lookup failed")

    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")

    from services import trial
    return {
        **_sanitize_tenant(tenant),
        "trial": trial.trial_status(tenant),
        "account": account_state(tenant),
    }


@router.post("/admin-reprompt/{tenant_id}")
async def admin_reprompt(
    tenant_id: str,
    x_admin_key: Annotated[str | None, Header()] = None,
):
    """Rebuild and push system prompt + patch Vapi assistant config for a tenant.
    Secured with VAPI_API_KEY as admin key (backend-only operation).
    """
    if x_admin_key != os.getenv("VAPI_API_KEY", ""):
        raise HTTPException(status_code=403, detail="Forbidden")
    try:
        tenant = await db.get_tenant_by_id(tenant_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Tenant lookup failed: {e}")
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")

    assistant_id = tenant.get("vapi_assistant_id")
    if not assistant_id:
        raise HTTPException(status_code=400, detail="No Vapi assistant on this tenant")

    # 1 — Patch top-level Vapi assistant config (endCallMessage, silence timeout)
    try:
        await vapi.update_assistant(assistant_id, {
            "endCallMessage": "",
            "silenceTimeoutSeconds": 10,
        })
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Vapi assistant patch failed: {e}")

    # 2 — Rebuild system prompt from template + KB and push to Vapi
    if tenant.get("industry") == "custom":
        return {"status": "config_patched_only", "note": "Custom industry — prompt not rebuilt"}
    try:
        result = await provisioning.rebuild_and_push_system_prompt(tenant)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Prompt rebuild failed: {e}")

    return {"status": "reprompted", **result}


@router.post("/repair-phone-url/{tenant_id}")
async def repair_phone_url(
    tenant_id: str,
    x_admin_key: Annotated[str | None, Header()] = None,
):
    """Patch the Vapi phone number for this tenant to include the correct serverUrl.

    This enables smart routing (assistant-request webhook) so date injection,
    caller recognition, and personalized greetings work on every call.
    Falls back to searching Vapi's phone list by E.164 number if the Vapi
    phone number ID isn't stored (covers tenants provisioned before this fix).
    """
    if x_admin_key != os.getenv("ADMIN_API_KEY", "") or not os.getenv("ADMIN_API_KEY", ""):
        raise HTTPException(status_code=403, detail="Forbidden")
    try:
        tenant = await db.get_tenant_by_id(tenant_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Tenant lookup failed: {e}")
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")

    twilio_phone = tenant.get("twilio_phone_number", "")
    vapi_phone_id = tenant.get("vapi_phone_number_id", "")
    server_url = f"{vapi.APP_BACKEND_URL}/webhooks/vapi-call-ended"

    # If we don't have the ID stored, search Vapi's list by E.164 number
    if not vapi_phone_id:
        try:
            numbers = await vapi.list_phone_numbers()
            for pn in numbers:
                if pn.get("number") == twilio_phone:
                    vapi_phone_id = pn.get("id", "")
                    break
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Vapi phone list failed: {e}")

    if not vapi_phone_id:
        raise HTTPException(status_code=404, detail=f"Could not find Vapi phone number for {twilio_phone}")

    try:
        await vapi.update_phone_number(vapi_phone_id, vapi.server_block(server_url))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Vapi PATCH failed: {e}")

    # Persist the ID so future repairs are instant
    await db.update_tenant(tenant_id, {"vapi_phone_number_id": vapi_phone_id})

    logger.info("Repaired serverUrl for tenant %s phone %s (%s)", tenant_id, twilio_phone, vapi_phone_id)
    return {"status": "repaired", "vapi_phone_id": vapi_phone_id, "server_url": server_url}
