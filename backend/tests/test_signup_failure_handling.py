"""Failed signups: close the sub-account they made, and tell the founder.

Found 2026-12-08. Pinecone was suspended for an overdue bill and every signup
failed at Step 6 for 9+ days. Nobody knew, and each failed attempt (plus its
retry) left an empty Twilio sub-account open, because the post-Step-3 rollback
released the number but never closed the account.
"""
import contextlib
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import onboarding
from services import email as email_mod
from services import knowledge as _knowledge_mod          # noqa: F401
from services import telephony as _telephony_mod          # noqa: F401
from services import vapi as _vapi_mod                    # noqa: F401
from services.provisioning import provision_tenant

SUB = "AC_test_sub"
TOKEN = "tok"
NUMBER = "+14165550100"
TENANT = "00000000-0000-0000-0000-000000000001"
PAYLOAD = {"business_name": "Test Realty", "industry": "realtor", "country": "CA",
           "website_url": "https://fake.example.com", "agent_name": "Alex"}


def _world(row: dict, *, embed=None, release=True, register_fails=False):
    """Every provider mocked; `row` is the tenant row as the DB holds it."""
    async def _insert(data):
        row.update(data, id=TENANT)
        return dict(row)

    async def _update(tid, p):
        row.update(p)
        return dict(row)

    async def _register(**kw):
        if register_fails:
            raise RuntimeError("canonical write refused")
        return {"status": "ok", "row": {"id": "r1", **kw}, "created": True}

    close = AsyncMock(return_value=True)
    stack = contextlib.ExitStack()
    for cm in (
        patch("db.supabase.insert_tenant", AsyncMock(side_effect=_insert)),
        patch("db.supabase.update_tenant", AsyncMock(side_effect=_update)),
        patch("db.supabase.get_tenant_by_id", AsyncMock(side_effect=lambda tid: dict(row))),
        patch("services.phone_registry.register_permanent", AsyncMock(side_effect=_register)),
        patch("services.phone_registry.mark_active", AsyncMock(return_value={"status": "ok"})),
        patch("services.telephony.create_subaccount",
              AsyncMock(return_value={"sid": SUB, "auth_token": TOKEN})),
        patch("services.telephony.find_available_number", AsyncMock(return_value=NUMBER)),
        patch("services.telephony.purchase_number_with_sid", AsyncMock(return_value=(NUMBER, "PN1"))),
        patch("services.telephony.release_number", AsyncMock(return_value=release)),
        patch("services.telephony.close_subaccount", close),
        patch("services.knowledge.scrape_website", AsyncMock(return_value="We sell homes.")),
        patch("services.knowledge.embed_and_store", embed or AsyncMock(return_value=3)),
        patch("services.vapi.build_assistant_config", MagicMock(return_value={"model": {}})),
        patch("services.vapi.create_suborg", AsyncMock(side_effect=RuntimeError("no suborg"))),
        patch("services.vapi.create_assistant", AsyncMock(return_value="asst")),
        patch("services.vapi.import_twilio_number", AsyncMock(return_value="vphone")),
        patch("services.provisioning._rollback_canonical_row", AsyncMock()),
    ):
        stack.enter_context(cm)
    return stack, close


async def test_a_step_6_failure_closes_the_sub_account_it_created():
    """The production failure: Pinecone 401 at Step 6."""
    row: dict = {}
    stack, close = _world(row, embed=AsyncMock(side_effect=RuntimeError("(401) Wrong API key")))
    with stack, pytest.raises(HTTPException) as exc:
        await provision_tenant(PAYLOAD)
    assert "Step 6" in exc.value.detail
    close.assert_awaited_once_with(SUB)


async def test_an_unconfirmed_release_keeps_the_sub_account_open():
    """Closing is irreversible; a number may still be on the account."""
    row: dict = {}
    stack, close = _world(row, embed=AsyncMock(side_effect=RuntimeError("boom")),
                          release=False)
    with stack, pytest.raises(HTTPException):
        await provision_tenant(PAYLOAD)
    close.assert_not_awaited()


async def test_a_step_13_failure_clears_the_closed_account_from_the_tenant_row():
    """Step 12 already wrote the sid; the row must not point at a dead account."""
    row: dict = {}
    stack, close = _world(row, register_fails=True)
    with stack, pytest.raises(HTTPException) as exc:
        await provision_tenant(PAYLOAD)
    assert "Step 13" in exc.value.detail
    close.assert_awaited_once_with(SUB)
    assert row["twilio_subaccount_sid"] is None
    assert row["twilio_auth_token"] is None


async def test_a_failed_close_leaves_the_tenant_row_alone():
    row: dict = {}
    stack, close = _world(row, register_fails=True)
    close.return_value = False
    with stack, pytest.raises(HTTPException):
        await provision_tenant(PAYLOAD)
    assert row["twilio_subaccount_sid"] == SUB


# ── the founder alert ──────────────────────────────────────────────────────

@pytest.fixture
def client(monkeypatch):
    app = FastAPI()
    app.include_router(onboarding.router)
    monkeypatch.setattr(onboarding.limiter, "enabled", False, raising=False)
    monkeypatch.setattr(onboarding, "card_required", lambda: False)
    monkeypatch.setattr(onboarding.country_access, "decide",
                        AsyncMock(return_value={"access": onboarding.country_access.ALLOWED,
                                                "pilot_grant": None, "reason": ""}))
    return TestClient(app, raise_server_exceptions=False)


def _post(client):
    return client.post("/onboarding/provision", json={
        "business_name": "Food.com", "industry": "custom", "country": "US",
        "website_url": "https://food.com", "agent_name": "Alex"})


@pytest.mark.parametrize("raised", [
    HTTPException(status_code=500, detail="Step 6 failed: (401) Wrong API key"),
    RuntimeError("something unexpected"),
])
def test_a_server_side_signup_failure_emails_the_founder(client, monkeypatch, raised):
    monkeypatch.setattr(onboarding.provisioning, "provision_tenant",
                        AsyncMock(side_effect=raised))
    sent = MagicMock(return_value=True)
    monkeypatch.setattr(email_mod, "send_signup_failure_alert_email", sent)
    r = _post(client)
    assert r.status_code == 500
    sent.assert_called_once()
    kw = sent.call_args.kwargs
    assert kw["business_name"] == "Food.com" and kw["country"] == "US"
    assert ("Step 6" in kw["detail"]) or ("something unexpected" in kw["detail"])


def test_a_customer_side_refusal_sends_no_alert(client, monkeypatch):
    monkeypatch.setattr(onboarding.provisioning, "provision_tenant", AsyncMock(
        side_effect=HTTPException(status_code=409, detail={"status": "country_already_set"})))
    sent = MagicMock(return_value=True)
    monkeypatch.setattr(email_mod, "send_signup_failure_alert_email", sent)
    assert _post(client).status_code == 409
    sent.assert_not_called()


def test_an_alert_that_cannot_send_does_not_change_the_response(client, monkeypatch):
    monkeypatch.setattr(onboarding.provisioning, "provision_tenant", AsyncMock(
        side_effect=HTTPException(status_code=500, detail="Step 6 failed")))
    monkeypatch.setattr(email_mod, "send_signup_failure_alert_email",
                        MagicMock(side_effect=RuntimeError("resend down")))
    r = _post(client)
    assert r.status_code == 500 and r.json()["detail"] == "Step 6 failed"


def test_the_alert_email_renders_and_escapes_the_error(monkeypatch):
    captured = {}
    monkeypatch.setattr(email_mod, "_send", lambda **kw: captured.update(kw) or True)
    assert email_mod.send_signup_failure_alert_email(
        business_name="<b>Acme</b>", country="US", industry="custom",
        website_url="", status_code=500, detail="Step 6 failed: <401>")
    assert "Signup failed — <b>Acme</b> (US)" == captured["subject"]
    assert "&lt;401&gt;" in captured["html_body"]
    assert "<b>Acme</b>" not in captured["html_body"]
