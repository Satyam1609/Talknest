"""
TalkNest — a marketplace where people list a skill (therapist, coach, friendly
conversation, language partner…) and clients pay to chat, voice call or video
call them, either right now (per minute) or as a booked, prepaid session.

Stack: FastAPI + SQLite (stdlib) + WebSockets (chat, notifications, WebRTC signaling).
Payments are MOCKED (see `mock_checkout`) — swap in Stripe before going live.

Trust & safety rules enforced by the server
------------------------------------------
* Instant calls: billing starts only once BOTH people are actually in the room.
  If they never both connect within CONNECT_TIMEOUT_S, nobody is charged.
* Booked sessions: the price is taken from the client's wallet and HELD by the
  platform (escrow). The provider is not paid at booking time.
* If the provider hasn't joined NO_SHOW_GRACE_S after the start time, the
  client is refunded in full automatically and the provider gets a strike.
* If the provider joins late, the session is extended so the client still gets
  the full booked duration.
* If the provider ends the session early (or drops off), the client is refunded
  for the unused minutes.
* Provider payouts are held for DISPUTE_WINDOW_S after a session, during which
  the client can report a problem; an admin then refunds or releases.
* Cancellation: client ≥24h ahead → full refund, later → 50% refund.
  Provider cancels → client always gets a full refund and provider gets a strike.
* MAX_STRIKES no-shows/cancellations within 30 days auto-suspends a provider.
* No double booking for providers or clients; no instant calls that would run
  into a booked session.
"""
import asyncio
import base64
import json
import os
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo, available_timezones

import bcrypt
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).parent
DB_PATH = os.environ.get("TALKNEST_DB", str(ROOT / "talknest.db"))
COOKIE = "tn_token"

# ---- Markets: India (INR) and the United States (USD) -----------------------------------
# Every wallet lives in ONE currency (its owner's market) and all amounts are stored in minor units
# (paise / cents). Providers price in their own currency. When a client and provider are in different
# markets, the price is converted once, at the current rate, and locked for that session.
CURRENCIES = ("USD", "INR")
RATES = {"USD": 1.0, "INR": 84.5}          # units per 1 USD — fallback; refreshed twice a day when online
RATES_UPDATED = 0
SYMBOLS = {"USD": "$", "INR": "₹"}
COUNTRY_CURRENCY = {"IN": "INR", "US": "USD"}
LANGUAGES = {"en": "English"}           # English only for launch; add more via static/i18n.js

PLATFORM_COMMISSION = 0.20               # platform keeps 20%
MONEY = {   # all amounts in minor units of that currency
    "USD": {"packs": [(5_00, 0, ""), (10_00, 5, ""), (25_00, 10, "Popular"), (50_00, 15, "Best value"),
                      (100_00, 20, ""), (200_00, 25, "")],
            "min_recharge": 5_00, "max_recharge": 500_00, "first_bonus_cap": 10_00,
            "listing_fee": 9_99, "min_withdraw": 10_00, "max_rate": 50_00, "tax": None},
    "INR": {"packs": [(100_00, 0, ""), (200_00, 5, ""), (500_00, 10, "Popular"), (1000_00, 15, "Best value"),
                      (2000_00, 20, ""), (5000_00, 25, "")],
            "min_recharge": 100_00, "max_recharge": 50000_00, "first_bonus_cap": 500_00,
            "listing_fee": 499_00, "min_withdraw": 500_00, "max_rate": 5000_00,
            "tax": ("GST", 18)},             # added on top of recharges, like Indian consultation apps
}
FIRST_RECHARGE_BONUS_PCT = 50            # +50% on the first recharge, up to first_bonus_cap
MIN_START_MINUTES = 5                    # need enough for 5 minutes to start an instant call
LOW_BALANCE_MINUTES = 2                  # warn during a call when this few minutes remain


def convert(amount, frm, to):
    """Convert minor units between currencies. Rupee prices are rounded to whole rupees."""
    if frm == to or not amount:
        return amount
    v = amount / RATES[frm] * RATES[to]
    v = round(v / 100) * 100 if to == "INR" else round(v)
    return max(v, 100 if to == "INR" else 1)


def fmt_money(minor, cur="USD"):
    v = minor / 100
    return f"{'-' if v < 0 else ''}{SYMBOLS.get(cur, cur + ' ')}{abs(v):,.{0 if minor % 100 == 0 and cur == 'INR' else 2}f}"


def user_cur(uid, conn=None):
    sql = "SELECT currency FROM users WHERE id=?"
    r = conn.execute(sql, (uid,)).fetchone() if conn else q1(sql, uid)
    return r["currency"] if r and r["currency"] in CURRENCIES else "USD"


def fm(minor, uid):
    """Format an amount in a user's own wallet currency."""
    return fmt_money(minor, user_cur(uid))


def refresh_rates():
    global RATES_UPDATED
    import urllib.request
    with urllib.request.urlopen("https://open.er-api.com/v6/latest/USD", timeout=10) as r:
        data = json.loads(r.read())
    inr = data.get("rates", {}).get("INR")
    if isinstance(inr, (int, float)) and 50 < inr < 200:   # sanity check
        RATES["INR"] = float(inr)
        RATES_UPDATED = now()


async def rates_loop():
    if os.environ.get("TALKNEST_LIVE_RATES", "1") != "1":
        return
    while True:
        try:
            await asyncio.to_thread(refresh_rates)
        except Exception as e:
            print("exchange-rate refresh failed, using last known rate:", repr(e))
        await asyncio.sleep(12 * 3600)


REQUEST_TIMEOUT_S = 60             # provider must accept an instant request within this
CONNECT_TIMEOUT_S = 90             # both must enter the room within this after accept
BILLING_INTERVAL_S = 60
DURATIONS = (15, 30, 60)           # bookable lengths (minutes)
SLOT_STEP_MIN = 30
MIN_NOTICE_S = 60 * 60             # book at least 1h ahead
BOOK_AHEAD_DAYS = 14
EARLY_JOIN_S = 5 * 60              # room opens 5 min before start
NO_SHOW_GRACE_S = 10 * 60          # wait this long before declaring a no-show
REMINDER_S = 15 * 60
FREE_CANCEL_S = 24 * 60 * 60       # client cancels earlier than this → full refund
LATE_CANCEL_REFUND = 0.5           # …otherwise 50% back
DISPUTE_WINDOW_S = 24 * 60 * 60    # payout held this long after a session
MAX_STRIKES = 3                    # in STRIKE_WINDOW_S → auto-suspend
STRIKE_WINDOW_S = 30 * 24 * 60 * 60
INSTANT_BUFFER_S = 30 * 60         # no instant calls this close to a booked session

CATEGORIES = [
    "Therapy & Wellness", "Friendly Conversation", "Career Coaching",
    "Language Practice", "Tech Help", "Fitness & Nutrition", "Astrology & Tarot",
    "Study Help",
]
OPEN_INSTANT = ("pending", "connecting", "active")


def now():
    return int(time.time())


# ---- Database --------------------------------------------------------------------
def connect():
    conn = sqlite3.connect(DB_PATH, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


@contextmanager
def tx():
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def q(sql, *args):
    conn = connect()
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


def q1(sql, *args):
    rows = q(sql, *args)
    return rows[0] if rows else None


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash BLOB NOT NULL,
  name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('client','provider','admin')),
  balance_cents INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD', language TEXT NOT NULL DEFAULT 'en', country TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS auth_tokens (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  headline TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Friendly Conversation', tags TEXT NOT NULL DEFAULT '',
  languages TEXT NOT NULL DEFAULT 'English', avatar_hue INTEGER NOT NULL DEFAULT 260,
  rate_chat INTEGER NOT NULL DEFAULT 100, rate_voice INTEGER NOT NULL DEFAULT 200,
  rate_video INTEGER NOT NULL DEFAULT 300,
  offers_chat INTEGER NOT NULL DEFAULT 1, offers_voice INTEGER NOT NULL DEFAULT 1,
  offers_video INTEGER NOT NULL DEFAULT 1,
  listing_paid INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 0,
  schedule TEXT NOT NULL DEFAULT '{"tz":"UTC","days":{}}',
  suspended INTEGER NOT NULL DEFAULT 0, photo TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), kind TEXT NOT NULL,
  amount_cents INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', call_id INTEGER, created_at INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD'
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('instant','scheduled')),
  client_id INTEGER NOT NULL REFERENCES users(id), provider_id INTEGER NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK(mode IN ('chat','voice','video')), rate_cents INTEGER NOT NULL,
  status TEXT NOT NULL, end_reason TEXT, ended_by TEXT, created_at INTEGER NOT NULL,
  accepted_at INTEGER, started_at INTEGER, ended_at INTEGER,
  minutes_billed INTEGER NOT NULL DEFAULT 0, total_cents INTEGER NOT NULL DEFAULT 0,
  -- scheduled sessions
  scheduled_start INTEGER, duration_min INTEGER, escrow_cents INTEGER NOT NULL DEFAULT 0,
  provider_joined_at INTEGER, client_joined_at INTEGER, reminded INTEGER NOT NULL DEFAULT 0,
  refund_cents INTEGER NOT NULL DEFAULT 0, payout_cents INTEGER NOT NULL DEFAULT 0,
  payout_status TEXT NOT NULL DEFAULT 'none', release_at INTEGER, dispute_reason TEXT,
  -- money: rate_cents/escrow/refund/total are in the CLIENT's currency; provider_* and payout in the PROVIDER's
  client_currency TEXT NOT NULL DEFAULT 'USD', provider_currency TEXT NOT NULL DEFAULT 'USD',
  provider_rate INTEGER NOT NULL DEFAULT 0, provider_total INTEGER NOT NULL DEFAULT 0,
  provider_earned INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS calls_status ON calls(status);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, call_id INTEGER NOT NULL REFERENCES calls(id),
  sender_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY, call_id INTEGER UNIQUE NOT NULL REFERENCES calls(id),
  provider_id INTEGER NOT NULL, client_id INTEGER NOT NULL,
  stars INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5), body TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY, reporter_id INTEGER NOT NULL, reported_id INTEGER NOT NULL,
  call_id INTEGER, reason TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '', read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
"""


def init_db():
    conn = connect()
    conn.executescript(SCHEMA)
    conn.close()
    # Instant calls can't survive a restart (billing loop is in memory). Booked sessions are
    # time-based and are picked up again by the scheduler.
    with tx() as c:
        c.execute("UPDATE calls SET status='ended', end_reason='Server restart', ended_by='system', ended_at=? "
                  "WHERE kind='instant' AND status IN ('pending','connecting','active')", (now(),))
        c.execute("UPDATE providers SET available=0")


# ---- Ledger & notifications ---------------------------------------------------------
def ledger(t, user_id, kind, amount, note, call_id=None, currency=None):
    """Move money and record it, in the user's own wallet currency.
    user_id=None is the platform's own account (then `currency` must be given)."""
    if user_id is not None:
        currency = user_cur(user_id, t)
        t.execute("UPDATE users SET balance_cents=balance_cents+? WHERE id=?", (amount, user_id))
    t.execute("INSERT INTO transactions (user_id,kind,amount_cents,note,call_id,created_at,currency) "
              "VALUES (?,?,?,?,?,?,?)", (user_id, kind, amount, note, call_id, now(), currency or "USD"))


def fire(coro):
    """Schedule a coroutine from sync code if an event loop is running."""
    try:
        asyncio.get_running_loop().create_task(coro)
    except RuntimeError:
        coro.close()


def notify(t, uid, body, link=""):
    nid = t.execute("INSERT INTO notifications (user_id,body,link,created_at) VALUES (?,?,?,?)",
                    (uid, body, link, now())).lastrowid
    fire(hub.send(uid, {"type": "notify", "notification": {"id": nid, "body": body, "link": link}}))


def push_call(call_id):
    c = q1("SELECT client_id, provider_id FROM calls WHERE id=?", call_id)
    for uid in (c["client_id"], c["provider_id"]):
        fire(hub.send(uid, {"type": "call_update", "call": call_view(call_id, uid)}))


def fmt_when(ts, tzname="UTC"):
    return datetime.fromtimestamp(ts, ZoneInfo(tzname)).strftime("%a %d %b, %H:%M ") + tzname


# ---- Auth -------------------------------------------------------------------------
def hash_pw(pw: str) -> bytes:
    return bcrypt.hashpw(pw.encode(), bcrypt.gensalt())


def user_from_token(token):
    if not token:
        return None
    return q1("SELECT u.* FROM auth_tokens t JOIN users u ON u.id=t.user_id WHERE t.token=?", token)


def current_user(request: Request, role=None):
    u = user_from_token(request.cookies.get(COOKIE))
    if not u:
        raise HTTPException(401, "Please log in")
    if role and u["role"] != role:
        raise HTTPException(403, f"This needs a {role} account")
    return u


def set_login(response: Response, user_id: int):
    token = secrets.token_urlsafe(32)
    with tx() as c:
        c.execute("INSERT INTO auth_tokens VALUES (?,?,?)", (token, user_id, now()))
    response.set_cookie(COOKIE, token, httponly=True, samesite="lax", max_age=60 * 60 * 24 * 30,
                        secure=os.environ.get("TALKNEST_SECURE_COOKIE") == "1")


def public_user(uid):
    u = q1("SELECT * FROM users WHERE id=?", uid)
    d = {k: u[k] for k in ("id", "email", "name", "role", "balance_cents", "currency", "language", "country")}
    d["first_recharge"] = u["role"] == "client" and is_first_recharge(uid)
    d["unread"] = q1("SELECT COUNT(*) FROM notifications WHERE user_id=? AND read=0", uid)[0]
    if u["role"] == "provider":
        d["provider"] = provider_dict(q1("SELECT p.*, u.name FROM providers p JOIN users u ON u.id=p.user_id "
                                         "WHERE user_id=?", uid))
        d["withdrawable_cents"] = withdrawable(uid)
        d["held_cents"] = q1("SELECT COALESCE(SUM(payout_cents),0) FROM calls WHERE provider_id=? "
                             "AND payout_status IN ('held','disputed')", uid)[0]
    return d


# ---- App -------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(_app):
    init_db()
    tasks = [asyncio.create_task(scheduler_loop()), asyncio.create_task(rates_loop())]
    yield
    for t in tasks:
        t.cancel()


app = FastAPI(title="TalkNest", lifespan=lifespan)


class SignupIn(BaseModel):
    email: str = Field(min_length=3, max_length=200)
    password: str = Field(min_length=8, max_length=200)
    name: str = Field(min_length=1, max_length=60)
    role: str
    over_18: bool
    agree_terms: bool
    currency: str = "USD"
    language: str = "en"
    country: str = ""


class LoginIn(BaseModel):
    email: str
    password: str


@app.post("/api/signup")
def signup(body: SignupIn, response: Response):
    if body.role not in ("client", "provider"):
        raise HTTPException(400, "Invalid role")
    if not (body.over_18 and body.agree_terms):
        raise HTTPException(400, "You must be 18+ and accept the community guidelines")
    email = body.email.strip().lower()
    if "@" not in email:
        raise HTTPException(400, "Invalid email")
    if q1("SELECT 1 FROM users WHERE email=?", email):
        raise HTTPException(400, "An account with that email already exists")
    with tx() as c:
        country = clean_country(body.country)
        cur = COUNTRY_CURRENCY.get(country, "USD")      # wallet currency follows the market
        lang = body.language if body.language in LANGUAGES else "en"
        uid = c.execute("INSERT INTO users (email,pw_hash,name,role,created_at,currency,language,country) "
                        "VALUES (?,?,?,?,?,?,?,?)", (email, hash_pw(body.password), body.name.strip(), body.role,
                                                     now(), cur, lang, country)).lastrowid
        if body.role == "provider":
            c.execute("INSERT INTO providers (user_id, avatar_hue, country) VALUES (?,?,?)",
                      (uid, secrets.randbelow(360), country))
    set_login(response, uid)
    return public_user(uid)


@app.post("/api/login")
def login(body: LoginIn, response: Response):
    u = q1("SELECT * FROM users WHERE email=?", body.email.strip().lower())
    if not u or not bcrypt.checkpw(body.password.encode(), u["pw_hash"]):
        raise HTTPException(401, "Wrong email or password")
    set_login(response, u["id"])
    return public_user(u["id"])


def clean_country(c):
    c = (c or "").strip().upper()
    return c if len(c) == 2 and c.isalpha() else ""


class PrefsIn(BaseModel):
    currency: str | None = None
    language: str | None = None
    country: str | None = None


@app.put("/api/me/prefs")
def set_prefs(body: PrefsIn, request: Request):
    u = current_user(request)
    with tx() as t:
        if body.currency and body.currency != u["currency"]:
            if body.currency not in CURRENCIES:
                raise HTTPException(400, "Unsupported currency")
            used = t.execute("SELECT 1 FROM transactions WHERE user_id=? UNION SELECT 1 FROM calls "
                             "WHERE client_id=? OR provider_id=? LIMIT 1", (u["id"], u["id"], u["id"])).fetchone()
            if used:
                raise HTTPException(400, f"Your wallet is in {u['currency']} and can't be switched once used")
            t.execute("UPDATE users SET currency=? WHERE id=?", (body.currency, u["id"]))
        if body.language:
            if body.language not in LANGUAGES:
                raise HTTPException(400, "Unsupported language")
            t.execute("UPDATE users SET language=? WHERE id=?", (body.language, u["id"]))
        if body.country is not None:
            t.execute("UPDATE users SET country=? WHERE id=?", (clean_country(body.country), u["id"]))
    return public_user(u["id"])


@app.post("/api/become-provider")
def become_provider(request: Request):
    """Let an existing client account switch to offering services."""
    u = current_user(request, "client")
    if q1(f"SELECT 1 FROM calls WHERE client_id=? AND status IN ('pending','connecting','active','booked')", u["id"]):
        raise HTTPException(400, "Finish or cancel your open bookings before switching to a provider account")
    with tx() as t:
        t.execute("UPDATE users SET role='provider' WHERE id=?", (u["id"],))
        t.execute("INSERT OR IGNORE INTO providers (user_id, avatar_hue) VALUES (?,?)", (u["id"], secrets.randbelow(360)))
    return public_user(u["id"])


@app.post("/api/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(COOKIE)
    if token:
        with tx() as c:
            c.execute("DELETE FROM auth_tokens WHERE token=?", (token,))
    response.delete_cookie(COOKIE)
    return {"ok": True}


@app.get("/api/me")
def me(request: Request):
    u = user_from_token(request.cookies.get(COOKIE))
    return public_user(u["id"]) if u else None


@app.get("/api/meta")
def meta():
    return {"categories": CATEGORIES, "commission": PLATFORM_COMMISSION,
            "durations": DURATIONS, "free_cancel_hours": FREE_CANCEL_S // 3600,
            "late_cancel_refund": LATE_CANCEL_REFUND, "no_show_grace_min": NO_SHOW_GRACE_S // 60,
            "early_join_min": EARLY_JOIN_S // 60, "dispute_window_hours": DISPUTE_WINDOW_S // 3600,
            "max_strikes": MAX_STRIKES,
            "first_bonus_pct": FIRST_RECHARGE_BONUS_PCT,
            "min_start_minutes": MIN_START_MINUTES, "low_balance_minutes": LOW_BALANCE_MINUTES,
            "currencies": {c: {"rate": RATES[c],
                               "packs": [{"amount": a, "bonus_pct": b, "label": l} for a, b, l in MONEY[c]["packs"]],
                               **{k: v for k, v in MONEY[c].items() if k != "packs"}} for c in CURRENCIES},
            "rates_updated": RATES_UPDATED, "languages": LANGUAGES, "countries": list(COUNTRY_CURRENCY)}


# ---- Notifications ---------------------------------------------------------------
@app.get("/api/notifications")
def notifications(request: Request):
    u = current_user(request)
    return [dict(r) for r in q("SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 30", u["id"])]


@app.post("/api/notifications/read")
def notifications_read(request: Request):
    u = current_user(request)
    with tx() as t:
        t.execute("UPDATE notifications SET read=1 WHERE user_id=?", (u["id"],))
    return {"ok": True}


# ---- Payments (MOCK) ----------------------------------------------------------------
def mock_checkout(amount_cents: int, description: str) -> str:
    """Stand-in for a payment processor.

    Production: create a Stripe Checkout Session, redirect, and only credit the wallet /
    mark the listing paid from the verified `checkout.session.completed` webhook.
    Pay providers via Stripe Connect transfers when a payout is released.
    """
    return "mock_" + secrets.token_hex(8)


class TopUpIn(BaseModel):
    amount: int = Field(gt=0)        # whole units of the wallet's currency (e.g. 500 = ₹500)


def is_first_recharge(uid, conn=None):
    sql = "SELECT 1 FROM transactions WHERE user_id=? AND kind='topup' LIMIT 1"
    return not (conn.execute(sql, (uid,)).fetchone() if conn else q1(sql, uid))


def recharge_bonus(amount, cur, first):
    pack_pct = next((b for a, b, _ in MONEY[cur]["packs"] if a == amount), 0)
    bonus = round(amount * pack_pct / 100)
    if first:
        bonus = max(bonus, min(round(amount * FIRST_RECHARGE_BONUS_PCT / 100), MONEY[cur]["first_bonus_cap"]))
    return bonus


def recharge_tax(amount, cur):
    tax = MONEY[cur]["tax"]
    return (tax[0], round(amount * tax[1] / 100)) if tax else (None, 0)


@app.post("/api/wallet/topup")
def topup(body: TopUpIn, request: Request):
    u = current_user(request, "client")
    cur = user_cur(u["id"])
    m = MONEY[cur]
    amount = body.amount * 100
    if not m["min_recharge"] <= amount <= m["max_recharge"]:
        raise HTTPException(400, f"Recharge between {fmt_money(m['min_recharge'], cur)} and "
                                 f"{fmt_money(m['max_recharge'], cur)}")
    tax_name, tax = recharge_tax(amount, cur)
    # Production: charge amount + tax via Razorpay (UPI/cards, India) or Stripe (US), credit from the webhook.
    ref = mock_checkout(amount + tax, f"TalkNest wallet recharge {cur} {body.amount}")
    with tx() as t:
        bonus = recharge_bonus(amount, cur, is_first_recharge(u["id"], t))
        paid = f" (paid {fmt_money(amount + tax, cur)} incl. {tax_name})" if tax else ""
        ledger(t, u["id"], "topup", amount, f"Wallet recharge {fmt_money(amount, cur)}{paid} · {ref}")
        if tax:
            ledger(t, None, "tax", tax, f"{tax_name} collected on recharge by user {u['id']}", currency=cur)
        if bonus:
            ledger(t, u["id"], "bonus", bonus, "Recharge bonus")
            ledger(t, None, "platform", -bonus, f"Recharge bonus for user {u['id']}", currency=cur)
    d = public_user(u["id"])
    d.update(bonus_cents=bonus, credited_cents=amount + bonus, tax_cents=tax)
    return d


def withdrawable(uid):
    """Only real earnings can be cashed out — never recharges or bonus credit."""
    earned = q1("SELECT COALESCE(SUM(amount_cents),0) FROM transactions WHERE user_id=? AND kind IN ('earning','payout')",
                uid)[0]
    return max(0, min(earned, q1("SELECT balance_cents FROM users WHERE id=?", uid)[0]))


@app.post("/api/provider/pay-listing")
def pay_listing(request: Request):
    u = current_user(request, "provider")
    if q1("SELECT listing_paid FROM providers WHERE user_id=?", u["id"])[0]:
        raise HTTPException(400, "Listing fee already paid")
    cur = user_cur(u["id"])
    fee = MONEY[cur]["listing_fee"]
    ref = mock_checkout(fee, "TalkNest provider listing fee")
    with tx() as t:
        t.execute("UPDATE providers SET listing_paid=1 WHERE user_id=?", (u["id"],))
        t.execute("INSERT INTO transactions (user_id,kind,amount_cents,note,created_at,currency) VALUES (?,?,?,?,?,?)",
                  (u["id"], "listing_fee", -fee, f"Listing fee, paid by card/UPI ({ref})", now(), cur))
        ledger(t, None, "platform", fee, f"Listing fee from user {u['id']}", currency=cur)
    return public_user(u["id"])


@app.post("/api/wallet/withdraw")
def withdraw(request: Request):
    u = current_user(request, "provider")
    amt, cur = withdrawable(u["id"]), user_cur(u["id"])
    if amt < MONEY[cur]["min_withdraw"]:
        raise HTTPException(400, f"Minimum withdrawal is {fmt_money(MONEY[cur]['min_withdraw'], cur)}")
    with tx() as t:
        ledger(t, u["id"], "payout", -amt, "Payout to bank (mock)")
    return public_user(u["id"])


@app.get("/api/wallet/transactions")
def transactions(request: Request):
    u = current_user(request)
    return [dict(r) for r in q("SELECT * FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 100", u["id"])]


# ---- Providers -------------------------------------------------------------------
def reliability(uid):
    """Share of booked sessions the provider honoured (didn't no-show or cancel)."""
    r = q1("""SELECT
        SUM(CASE WHEN status IN ('completed','client_no_show') THEN 1 ELSE 0 END) good,
        SUM(CASE WHEN status='provider_no_show' OR (status='cancelled' AND ended_by='provider') THEN 1 ELSE 0 END) bad
        FROM calls WHERE provider_id=? AND kind='scheduled'""", uid)
    good, bad = r["good"] or 0, r["bad"] or 0
    return None if good + bad == 0 else round(100 * good / (good + bad))


def strikes(uid):
    return q1("""SELECT COUNT(*) FROM calls WHERE provider_id=? AND kind='scheduled' AND ended_at>=?
                 AND (status='provider_no_show' OR (status='cancelled' AND ended_by='provider'))""",
              uid, now() - STRIKE_WINDOW_S)[0]


def check_suspension(t, uid):
    n = t.execute("""SELECT COUNT(*) FROM calls WHERE provider_id=? AND kind='scheduled' AND ended_at>=?
                     AND (status='provider_no_show' OR (status='cancelled' AND ended_by='provider'))""",
                  (uid, now() - STRIKE_WINDOW_S)).fetchone()[0]
    if n >= MAX_STRIKES:
        t.execute("UPDATE providers SET suspended=1, available=0 WHERE user_id=?", (uid,))
        notify(t, uid, f"Your listing is suspended after {n} missed or cancelled bookings in 30 days. "
                       "Contact support to appeal.", "#/dashboard")
    elif n == MAX_STRIKES - 1:
        notify(t, uid, f"Warning: {n} missed/cancelled bookings in 30 days. One more and your listing is "
                       "suspended.", "#/dashboard")


def provider_dict(p, viewer_cur=None):
    if p is None:
        return None
    d = dict(p)
    d["currency"] = user_cur(p["user_id"])
    # Prices in the viewer's currency (exact when it's the same market, converted otherwise).
    vc = viewer_cur if viewer_cur in CURRENCIES else d["currency"]
    d["price_currency"] = vc
    d["prices"] = {m: convert(p[f"rate_{m}"], d["currency"], vc) for m in ("chat", "voice", "video")}
    d["tags"] = [x for x in p["tags"].split(",") if x.strip()]
    d["schedule"] = json.loads(p["schedule"])
    stats = q1("SELECT COUNT(*) n, AVG(stars) avg FROM reviews WHERE provider_id=?", p["user_id"])
    d["review_count"] = stats["n"]
    d["rating"] = round(stats["avg"], 1) if stats["avg"] else None
    d["sessions"] = q1("SELECT COUNT(*) FROM calls WHERE provider_id=? AND started_at IS NOT NULL", p["user_id"])[0]
    d["reliability"] = reliability(p["user_id"])
    d["strikes"] = strikes(p["user_id"])
    d["online"] = bool(p["available"]) and not p["suspended"] and hub.is_online(p["user_id"])
    d["busy"] = d["online"] and bool(q1("SELECT 1 FROM calls WHERE provider_id=? AND status IN ('connecting','active')",
                                        p["user_id"]))
    d["has_schedule"] = any(d["schedule"].get("days", {}).values())
    return d


LISTED = "p.listing_paid=1 AND p.suspended=0 AND p.headline != ''"


@app.get("/api/providers")
def list_providers(request: Request, category: str = "", search: str = "", online: bool = False, language: str = "",
                   currency: str = ""):
    vc = viewer_currency(request, currency)
    sql = f"SELECT p.*, u.name FROM providers p JOIN users u ON u.id=p.user_id WHERE {LISTED}"
    args = []
    if category:
        sql += " AND p.category=?"
        args.append(category)
    if search:
        sql += " AND (u.name LIKE ? OR p.headline LIKE ? OR p.tags LIKE ? OR p.bio LIKE ?)"
        args += [f"%{search}%"] * 4
    if language:
        sql += " AND p.languages LIKE ?"
        args.append(f"%{language}%")
    out = [provider_dict(p, vc) for p in q(sql, *args)]
    if online:
        out = [p for p in out if p["online"]]
    out.sort(key=lambda p: (not p["online"], -(p["rating"] or 0), -p["sessions"]))
    return out


@app.get("/api/languages-spoken")
def languages_spoken():
    """Distinct languages listed providers speak (for the browse filter)."""
    seen = {}
    for r in q(f"SELECT p.languages FROM providers p WHERE {LISTED}"):
        for lang in r["languages"].split(","):
            lang = lang.strip()
            if lang:
                seen[lang.lower()] = lang
    return sorted(seen.values())


def viewer_currency(request, asked=""):
    """Logged-in viewers always see their wallet currency; guests pick (defaults to USD)."""
    u = user_from_token(request.cookies.get(COOKIE))
    if u:
        return user_cur(u["id"])
    return asked if asked in CURRENCIES else "USD"


@app.get("/api/providers/{uid}")
def get_provider(uid: int, request: Request, currency: str = ""):
    p = q1(f"SELECT p.*, u.name FROM providers p JOIN users u ON u.id=p.user_id WHERE p.user_id=? AND {LISTED}", uid)
    if not p:
        raise HTTPException(404, "Provider not found")
    d = provider_dict(p, viewer_currency(request, currency))
    d["reviews"] = [dict(r) for r in q(
        "SELECT r.stars, r.body, r.created_at, u.name client_name FROM reviews r JOIN users u ON u.id=r.client_id "
        "WHERE r.provider_id=? ORDER BY r.id DESC LIMIT 20", uid)]
    return d


class ProfileIn(BaseModel):
    headline: str = Field(max_length=100)
    bio: str = Field(max_length=2000)
    category: str
    tags: str = Field(max_length=200)
    languages: str = Field(max_length=100)
    rate_chat: int = Field(ge=0)       # minor units of the provider's own currency
    rate_voice: int = Field(ge=0)
    rate_video: int = Field(ge=0)
    offers_chat: bool
    offers_voice: bool
    offers_video: bool
    country: str = ""


@app.put("/api/provider/profile")
def update_profile(body: ProfileIn, request: Request):
    u = current_user(request, "provider")
    if body.category not in CATEGORIES:
        raise HTTPException(400, "Unknown category")
    if not (body.offers_chat or body.offers_voice or body.offers_video):
        raise HTTPException(400, "Offer at least one of chat, voice or video")
    mx = MONEY[user_cur(u["id"])]["max_rate"]
    if max(body.rate_chat, body.rate_voice, body.rate_video) > mx:
        raise HTTPException(400, f"Maximum rate is {fmt_money(mx, user_cur(u['id']))} per minute")
    tags = ",".join(x.strip() for x in body.tags.split(",") if x.strip())[:200]
    with tx() as t:
        t.execute("""UPDATE providers SET headline=?, bio=?, category=?, tags=?, languages=?,
                     rate_chat=?, rate_voice=?, rate_video=?, offers_chat=?, offers_voice=?, offers_video=?, country=?
                     WHERE user_id=?""",
                  (body.headline.strip(), body.bio.strip(), body.category, tags, body.languages.strip(),
                   body.rate_chat, body.rate_voice, body.rate_video,
                   int(body.offers_chat), int(body.offers_voice), int(body.offers_video), clean_country(body.country), u["id"]))
    return public_user(u["id"])


class ScheduleIn(BaseModel):
    tz: str
    days: dict[str, list[list[int]]]   # "0"(Mon)…"6" → [[start_min, end_min], …] local time


@app.put("/api/provider/schedule")
def update_schedule(body: ScheduleIn, request: Request):
    u = current_user(request, "provider")
    if body.tz not in available_timezones() and body.tz != "UTC":
        raise HTTPException(400, "Unknown timezone")
    clean = {}
    for k, wins in body.days.items():
        if k not in {str(i) for i in range(7)}:
            raise HTTPException(400, "Bad weekday")
        ok = []
        for w in wins:
            if len(w) != 2 or not (0 <= w[0] < w[1] <= 1440) or w[1] - w[0] < min(DURATIONS):
                raise HTTPException(400, "Each window must be at least 15 minutes and within the day")
            ok.append([int(w[0]), int(w[1])])
        if ok:
            clean[k] = ok
    with tx() as t:
        t.execute("UPDATE providers SET schedule=? WHERE user_id=?",
                  (json.dumps({"tz": body.tz, "days": clean}), u["id"]))
    return public_user(u["id"])


UPLOAD_DIR = Path(os.environ.get("TALKNEST_UPLOADS", str(ROOT / "uploads")))
PHOTO_TYPES = {b"\xff\xd8\xff": "jpg", b"\x89PNG": "png", b"RIFF": "webp"}


class PhotoIn(BaseModel):
    data_url: str = Field(max_length=4_000_000)


@app.post("/api/provider/photo")
def upload_photo(body: PhotoIn, request: Request):
    """Profile photo as a data: URL (keeps the server free of multipart deps). Max ~2.5 MB."""
    u = current_user(request, "provider")
    try:
        raw = base64.b64decode(body.data_url.split(",", 1)[1], validate=True)
    except Exception:
        raise HTTPException(400, "Couldn't read that image")
    ext = next((e for magic, e in PHOTO_TYPES.items() if raw.startswith(magic)), None)
    if not ext or (ext == "webp" and raw[8:12] != b"WEBP"):
        raise HTTPException(400, "Use a JPG, PNG or WebP image")
    if len(raw) > 2_500_000:
        raise HTTPException(400, "Image must be under 2.5 MB")
    UPLOAD_DIR.mkdir(exist_ok=True)
    for old in UPLOAD_DIR.glob(f"{u['id']}-*"):
        old.unlink()
    name = f"{u['id']}-{secrets.token_hex(4)}.{ext}"
    (UPLOAD_DIR / name).write_bytes(raw)
    with tx() as t:
        t.execute("UPDATE providers SET photo=? WHERE user_id=?", (f"/uploads/{name}", u["id"]))
    return public_user(u["id"])


class AvailIn(BaseModel):
    available: bool


@app.post("/api/provider/availability")
def set_availability(body: AvailIn, request: Request):
    u = current_user(request, "provider")
    p = q1("SELECT * FROM providers WHERE user_id=?", u["id"])
    if body.available:
        if p["suspended"]:
            raise HTTPException(403, "Your listing is suspended")
        if not p["listing_paid"]:
            raise HTTPException(400, "Pay the listing fee before going online")
        if not p["headline"]:
            raise HTTPException(400, "Add a headline to your profile first")
    with tx() as t:
        t.execute("UPDATE providers SET available=? WHERE user_id=?", (int(body.available), u["id"]))
    return public_user(u["id"])


# ---- Scheduling ------------------------------------------------------------------
def busy_ranges(user_col, uid, conn=None):
    sql = (f"SELECT scheduled_start s, scheduled_start + duration_min*60 e FROM calls "
           f"WHERE {user_col}=? AND kind='scheduled' AND status IN ('booked','active')")
    rows = (conn.execute(sql, (uid,)).fetchall() if conn else q(sql, uid))
    return [(r["s"], r["e"]) for r in rows]


def overlaps(s, e, ranges):
    return any(s < re_ and rs < e for rs, re_ in ranges)


def open_slots(p, duration, client_id=None):
    sched = json.loads(p["schedule"])
    tz = ZoneInfo(sched.get("tz", "UTC"))
    t0 = now()
    taken = busy_ranges("provider_id", p["user_id"])
    if client_id:
        taken += busy_ranges("client_id", client_id)
    today = datetime.fromtimestamp(t0, tz).date()
    out = []
    for d in range(BOOK_AHEAD_DAYS + 1):
        day = today + timedelta(days=d)
        for s_min, e_min in sched.get("days", {}).get(str(day.weekday()), []):
            m = s_min
            while m + duration <= e_min:
                start = int((datetime(day.year, day.month, day.day, tzinfo=tz) + timedelta(minutes=m)).timestamp())
                end = start + duration * 60
                if t0 + MIN_NOTICE_S <= start <= t0 + BOOK_AHEAD_DAYS * 86400 and not overlaps(start, end, taken):
                    out.append(start)
                m += SLOT_STEP_MIN
    return sorted(set(out))


def bookable_provider(pid):
    p = q1(f"SELECT p.*, u.name FROM providers p JOIN users u ON u.id=p.user_id WHERE p.user_id=? AND {LISTED}", pid)
    if not p:
        raise HTTPException(404, "Provider not found or not taking bookings")
    return p


@app.get("/api/providers/{pid}/slots")
def slots(pid: int, mode: str, duration: int, request: Request):
    if duration not in DURATIONS or mode not in ("chat", "voice", "video"):
        raise HTTPException(400, "Bad mode or duration")
    p = bookable_provider(pid)
    u = user_from_token(request.cookies.get(COOKIE))
    vc = viewer_currency(request, request.query_params.get("currency", ""))
    return {"slots": open_slots(p, duration, u["id"] if u else None), "provider_tz": json.loads(p["schedule"])["tz"],
            "price_cents": convert(p[f"rate_{mode}"], user_cur(p["user_id"]), vc) * duration, "currency": vc}


class BookIn(BaseModel):
    provider_id: int
    mode: str
    duration: int
    start: int


@app.post("/api/bookings")
def book(body: BookIn, request: Request):
    u = current_user(request, "client")
    if body.duration not in DURATIONS or body.mode not in ("chat", "voice", "video"):
        raise HTTPException(400, "Bad mode or duration")
    p = bookable_provider(body.provider_id)
    if not p[f"offers_{body.mode}"]:
        raise HTTPException(400, f"This provider doesn't offer {body.mode}")
    pcur, ccur = user_cur(p["user_id"]), user_cur(u["id"])
    prate = p[f"rate_{body.mode}"]
    rate = convert(prate, pcur, ccur)            # client's per-minute price, locked now
    price = rate * body.duration
    with tx() as t:
        # Re-check inside the write lock so two people can't grab the same slot.
        if body.start not in open_slots(p, body.duration, u["id"]):
            raise HTTPException(409, "That time is no longer available — pick another slot")
        if overlaps(body.start, body.start + body.duration * 60, busy_ranges("provider_id", p["user_id"], t)):
            raise HTTPException(409, "That time was just booked by someone else")
        bal = t.execute("SELECT balance_cents FROM users WHERE id=?", (u["id"],)).fetchone()[0]
        if bal < price:
            raise HTTPException(402, {"msg": f"This session costs {fm(price, u['id'])}. Recharge your wallet to book it.",
                                      "needed_cents": price - bal})
        cid = t.execute("""INSERT INTO calls (kind,client_id,provider_id,mode,rate_cents,status,created_at,
                           scheduled_start,duration_min,escrow_cents,client_currency,provider_currency,provider_rate,
                           provider_total) VALUES ('scheduled',?,?,?,?,'booked',?,?,?,?,?,?,?,?)""",
                        (u["id"], p["user_id"], body.mode, rate, now(), body.start, body.duration, price,
                         ccur, pcur, prate, prate * body.duration)).lastrowid
        ledger(t, u["id"], "booking_hold", -price,
               f"Booked {body.duration}-min {body.mode} with {p['name']} — held until the session", cid)
        tzname = json.loads(p["schedule"])["tz"]
        notify(t, p["user_id"], f"New booking: {u['name']}, {body.duration}-min {body.mode}, "
                                f"{fmt_when(body.start, tzname)}", "#/sessions")
    return call_view(cid, u["id"])


def refund(t, c, cents, note):
    if cents > 0:
        ledger(t, c["client_id"], "refund", cents, note, c["id"])


def hold_payout(t, c, payable, refund_cents):
    """Client ended up paying `payable` (client currency). The provider's share of the session — in the
    provider's own currency — is held for the dispute window."""
    frac = payable / c["escrow_cents"] if c["escrow_cents"] else 0
    payout = round(c["provider_total"] * frac * (1 - PLATFORM_COMMISSION))
    t.execute("UPDATE calls SET payout_cents=?, refund_cents=?, payout_status=?, release_at=? WHERE id=?",
              (payout, refund_cents, "held" if payout > 0 else "none", now() + DISPUTE_WINDOW_S, c["id"]))


def release_payout(t, c, note="Session payout released"):
    payable = c["escrow_cents"] - c["refund_cents"]
    ledger(t, c["provider_id"], "earning", c["payout_cents"], f"{note} — session #{c['id']}", c["id"])
    # Platform keeps the difference (recorded per currency when the two sides use different ones).
    ledger(t, None, "platform", payable, f"Session revenue #{c['id']}", c["id"], c["client_currency"])
    ledger(t, None, "platform", -c["payout_cents"], f"Provider payout #{c['id']}", c["id"], c["provider_currency"])
    t.execute("UPDATE calls SET payout_status='released' WHERE id=?", (c["id"],))


@app.post("/api/calls/{call_id}/cancel")
def cancel_booking(call_id: int, request: Request):
    u = current_user(request)
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or u["id"] not in (c["client_id"], c["provider_id"]) or c["kind"] != "scheduled":
            raise HTTPException(404, "Booking not found")
        if c["status"] != "booked":
            raise HTTPException(400, "Only upcoming bookings can be cancelled")
        if now() >= c["scheduled_start"]:
            raise HTTPException(400, "This session has already started — join the room or wait for it to resolve")
        by = "client" if u["id"] == c["client_id"] else "provider"
        if by == "provider":
            back, reason = c["escrow_cents"], "Cancelled by provider — full refund"
        elif c["scheduled_start"] - now() >= FREE_CANCEL_S:
            back, reason = c["escrow_cents"], "Cancelled by client — full refund"
        else:
            back = round(c["escrow_cents"] * LATE_CANCEL_REFUND)
            reason = f"Late cancellation by client — {int(LATE_CANCEL_REFUND*100)}% refunded"
        t.execute("UPDATE calls SET status='cancelled', ended_by=?, end_reason=?, ended_at=? WHERE id=?",
                  (by, reason, now(), call_id))
        refund(t, c, back, f"Refund for booking #{call_id} ({reason.split(' — ')[0].lower()})")
        if c["escrow_cents"] - back:
            hold_payout(t, c, c["escrow_cents"] - back, back)
            release_payout(t, t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone(),
                           "Late-cancellation fee")
        other = c["provider_id"] if by == "client" else c["client_id"]
        notify(t, other, f"Booking #{call_id} was cancelled. {reason}.", "#/sessions")
        if by == "provider":
            check_suspension(t, c["provider_id"])
    push_call(call_id)
    return call_view(call_id, u["id"])


# ---- Calls (shared) ----------------------------------------------------------------
def session_end_at(c):
    """Booked sessions run their full length from when the provider actually showed up."""
    if c["kind"] != "scheduled":
        return None
    begin = max(c["scheduled_start"], c["provider_joined_at"] or c["scheduled_start"])
    return begin + c["duration_min"] * 60


def call_view(call_id: int, viewer_id: int):
    c = q1("""SELECT c.*, cu.name client_name, pu.name provider_name, p.avatar_hue, p.photo provider_photo, p.schedule
              FROM calls c JOIN users cu ON cu.id=c.client_id JOIN users pu ON pu.id=c.provider_id
              JOIN providers p ON p.user_id=c.provider_id WHERE c.id=?""", call_id)
    if not c:
        return None
    viewer = q1("SELECT role FROM users WHERE id=?", viewer_id)
    if viewer_id not in (c["client_id"], c["provider_id"]) and (not viewer or viewer["role"] != "admin"):
        return None
    d = dict(c)
    d.pop("schedule")
    d["you_are"] = "client" if viewer_id == c["client_id"] else "provider"
    d["reviewed"] = bool(q1("SELECT 1 FROM reviews WHERE call_id=?", call_id))
    d["end_at"] = session_end_at(c)
    d["server_now"] = now()
    # What THIS viewer sees, in their own currency.
    if d["you_are"] == "client":
        d.update(my_currency=c["client_currency"], my_rate=c["rate_cents"],
                 my_amount=c["escrow_cents"] - c["refund_cents"] if c["kind"] == "scheduled" else c["total_cents"])
    else:
        est = round(c["provider_total"] * (1 - PLATFORM_COMMISSION))
        d.update(my_currency=c["provider_currency"], my_rate=c["provider_rate"],
                 my_amount=(c["payout_cents"] if c["payout_status"] != "none" else est) if c["kind"] == "scheduled"
                 else c["provider_earned"])
    return d


@app.get("/api/calls/{call_id}")
def get_call(call_id: int, request: Request):
    u = current_user(request)
    d = call_view(call_id, u["id"])
    if not d:
        raise HTTPException(404, "Session not found")
    d["messages"] = [dict(m) for m in q("SELECT * FROM messages WHERE call_id=? ORDER BY id", call_id)]
    return d


@app.get("/api/calls")
def my_calls(request: Request):
    u = current_user(request)
    rows = q("""SELECT id FROM calls WHERE client_id=? OR provider_id=?
                ORDER BY COALESCE(scheduled_start, created_at) DESC LIMIT 100""", u["id"], u["id"])
    return [call_view(r["id"], u["id"]) for r in rows]


# ---- Instant calls ----------------------------------------------------------------
class CallIn(BaseModel):
    provider_id: int
    mode: str


@app.post("/api/calls")
async def request_call(body: CallIn, request: Request):
    u = current_user(request, "client")
    if body.mode not in ("chat", "voice", "video"):
        raise HTTPException(400, "Invalid mode")
    p = bookable_provider(body.provider_id)
    if not p[f"offers_{body.mode}"]:
        raise HTTPException(400, f"This provider doesn't offer {body.mode}")
    if not (p["available"] and hub.is_online(p["user_id"])):
        raise HTTPException(400, "This provider is offline right now — book a time instead")
    if q1(f"SELECT 1 FROM calls WHERE provider_id=? AND status IN {OPEN_INSTANT}", p["user_id"]):
        raise HTTPException(400, "This provider is in another session — try again shortly")
    if overlaps(now(), now() + INSTANT_BUFFER_S, busy_ranges("provider_id", p["user_id"])):
        raise HTTPException(400, "This provider has a booked session starting soon — book a time instead")
    if q1(f"SELECT 1 FROM calls WHERE client_id=? AND status IN {OPEN_INSTANT}", u["id"]):
        raise HTTPException(400, "You already have a session open")
    pcur, ccur = user_cur(p["user_id"]), user_cur(u["id"])
    prate = p[f"rate_{body.mode}"]
    rate = convert(prate, pcur, ccur)
    need = rate * MIN_START_MINUTES
    if u["balance_cents"] < need:
        raise HTTPException(402, {"msg": f"You need at least {MIN_START_MINUTES} minutes of balance "
                                         f"({fm(need, u['id'])}) to start this {body.mode}.",
                                  "needed_cents": need - u["balance_cents"]})
    with tx() as t:
        cid = t.execute("INSERT INTO calls (kind,client_id,provider_id,mode,rate_cents,status,created_at,"
                        "client_currency,provider_currency,provider_rate) VALUES ('instant',?,?,?,?,'pending',?,?,?,?)",
                        (u["id"], p["user_id"], body.mode, rate, now(), ccur, pcur, prate)).lastrowid
    await hub.send(p["user_id"], {"type": "incoming", "call": call_view(cid, p["user_id"])})
    asyncio.create_task(expire_request(cid))
    return call_view(cid, u["id"])


async def expire_request(call_id: int):
    await asyncio.sleep(REQUEST_TIMEOUT_S)
    end_call(call_id, "missed", "No answer — you weren't charged", "system")


@app.post("/api/calls/{call_id}/accept")
def accept_call(call_id: int, request: Request):
    u = current_user(request, "provider")
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or c["provider_id"] != u["id"]:
            raise HTTPException(404, "Session not found")
        if c["status"] != "pending":
            raise HTTPException(400, "This request is no longer waiting")
        t.execute("UPDATE calls SET status='connecting', accepted_at=? WHERE id=?", (now(), call_id))
    push_call(call_id)
    return call_view(call_id, u["id"])


@app.post("/api/calls/{call_id}/decline")
def decline_call(call_id: int, request: Request):
    u = current_user(request)
    c = q1("SELECT * FROM calls WHERE id=?", call_id)
    if not c or u["id"] not in (c["provider_id"], c["client_id"]) or c["status"] != "pending":
        raise HTTPException(400, "This request is no longer waiting")
    by = "provider" if u["id"] == c["provider_id"] else "client"
    end_call(call_id, "declined", "Declined by provider" if by == "provider" else "Cancelled by client", by)
    return {"ok": True}


@app.post("/api/calls/{call_id}/end")
def end_call_route(call_id: int, request: Request):
    u = current_user(request)
    c = q1("SELECT * FROM calls WHERE id=?", call_id)
    if not c or u["id"] not in (c["provider_id"], c["client_id"]):
        raise HTTPException(404, "Session not found")
    by = "client" if u["id"] == c["client_id"] else "provider"
    if c["status"] in ("connecting", "active"):
        end_call(call_id, "ended", f"Ended by {by}", by)
    return call_view(call_id, u["id"])


def end_call(call_id: int, status: str, reason: str, ended_by: str):
    """Finish an instant or booked session and settle money. Idempotent."""
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or c["status"] not in ("pending", "connecting", "active"):
            return
        if c["kind"] == "scheduled":
            settle_scheduled(t, c, ended_by)
            return
        if c["status"] == "connecting":
            reason = "Couldn't connect — you weren't charged" if ended_by == "system" else reason
        t.execute("UPDATE calls SET status=?, end_reason=?, ended_by=?, ended_at=? WHERE id=?",
                  (status, reason, ended_by, now(), call_id))
    push_call(call_id)


def settle_scheduled(t, c, ended_by):
    """An active booked session ended. Refund unused time if the provider cut it short."""
    ts = now()
    end_at = session_end_at(c)
    total = c["duration_min"] * 60
    refund_cents = 0
    if ended_by == "provider" and ts < end_at:
        unused = (end_at - ts) / total
        refund_cents = round(c["escrow_cents"] * min(1, unused))
        reason = "Provider ended early — unused time refunded"
    elif ts < end_at:
        reason = "Ended early by client" if ended_by == "client" else "Ended early"
    else:
        reason = "Completed"
    refund(t, c, refund_cents, f"Refund for unused time, session #{c['id']}")
    t.execute("UPDATE calls SET status='completed', end_reason=?, ended_by=?, ended_at=?, total_cents=? WHERE id=?",
              (reason, ended_by, ts, c["escrow_cents"] - refund_cents, c["id"]))
    hold_payout(t, c, c["escrow_cents"] - refund_cents, refund_cents)
    fire(_push_later(c["id"]))


async def _push_later(call_id):
    push_call(call_id)


def bill_minute(call_id: int) -> bool:
    """Charge the client for one started minute of an instant call."""
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or c["status"] != "active":
            return False
        rate = c["rate_cents"]
        if t.execute("SELECT balance_cents FROM users WHERE id=?", (c["client_id"],)).fetchone()[0] < rate:
            return False
        share = round(c["provider_rate"] * (1 - PLATFORM_COMMISSION))     # provider's currency
        minute = c["minutes_billed"] + 1
        label = f"{c['mode'].title()} session #{call_id}, minute {minute}"
        ledger(t, c["client_id"], "session", -rate, label, call_id)
        ledger(t, c["provider_id"], "earning", share, f"{label} (after {int(PLATFORM_COMMISSION*100)}% fee)", call_id)
        ledger(t, None, "platform", rate, f"Session revenue #{call_id}", call_id, c["client_currency"])
        ledger(t, None, "platform", -share, f"Provider share #{call_id}", call_id, c["provider_currency"])
        t.execute("UPDATE calls SET minutes_billed=?, total_cents=total_cents+?, provider_earned=provider_earned+? "
                  "WHERE id=?", (minute, rate, share, call_id))
        return True


async def billing_loop(call_id: int):
    while True:
        if not bill_minute(call_id):
            if q1("SELECT status FROM calls WHERE id=?", call_id)["status"] == "active":
                end_call(call_id, "ended", "Client ran out of balance", "system")
            return
        c = q1("SELECT client_id, provider_id, rate_cents FROM calls WHERE id=?", call_id)
        client_bal = q1("SELECT balance_cents FROM users WHERE id=?", c["client_id"])[0]
        # Minutes the client can still afford after the one just charged.
        left = client_bal // c["rate_cents"] if c["rate_cents"] else 9999
        for uid in (c["client_id"], c["provider_id"]):
            await hub.send(uid, {"type": "billing", "call": call_view(call_id, uid), "minutes_left": left,
                                 "balance_cents": q1("SELECT balance_cents FROM users WHERE id=?", uid)[0]})
        await asyncio.sleep(BILLING_INTERVAL_S)


def join_room(call_id: int, uid: int):
    """Record that a participant is actually in the room. Starts the session when both are."""
    start_billing = False
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or uid not in (c["client_id"], c["provider_id"]):
            return
        if c["status"] not in ("connecting", "booked", "active"):
            return
        if c["status"] == "booked" and now() < c["scheduled_start"] - EARLY_JOIN_S:
            return
        col = "client_joined_at" if uid == c["client_id"] else "provider_joined_at"
        if c[col] is None:
            t.execute(f"UPDATE calls SET {col}=? WHERE id=?", (now(), call_id))
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if c["status"] != "active" and c["client_joined_at"] and c["provider_joined_at"]:
            t.execute("UPDATE calls SET status='active', started_at=? WHERE id=?", (now(), call_id))
            start_billing = c["kind"] == "instant"
    if start_billing:
        asyncio.get_running_loop().create_task(billing_loop(call_id))
    push_call(call_id)


# ---- Reviews, disputes, reports -----------------------------------------------------
class ReviewIn(BaseModel):
    stars: int = Field(ge=1, le=5)
    body: str = Field(default="", max_length=1000)


@app.post("/api/calls/{call_id}/review")
def review(call_id: int, body: ReviewIn, request: Request):
    u = current_user(request)
    c = q1("SELECT * FROM calls WHERE id=?", call_id)
    if not c or c["client_id"] != u["id"]:
        raise HTTPException(404, "Session not found")
    if not c["started_at"] or c["status"] not in ("ended", "completed"):
        raise HTTPException(400, "You can review a session after it has taken place")
    if q1("SELECT 1 FROM reviews WHERE call_id=?", call_id):
        raise HTTPException(400, "Already reviewed")
    with tx() as t:
        t.execute("INSERT INTO reviews (call_id,provider_id,client_id,stars,body,created_at) VALUES (?,?,?,?,?,?)",
                  (call_id, c["provider_id"], u["id"], body.stars, body.body.strip(), now()))
    return {"ok": True}


class DisputeIn(BaseModel):
    reason: str = Field(min_length=5, max_length=1000)


@app.post("/api/calls/{call_id}/dispute")
def dispute(call_id: int, body: DisputeIn, request: Request):
    u = current_user(request)
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or c["client_id"] != u["id"]:
            raise HTTPException(404, "Session not found")
        if c["payout_status"] != "held" or now() >= c["release_at"]:
            raise HTTPException(400, "The window to report a problem with this session has closed")
        t.execute("UPDATE calls SET payout_status='disputed', dispute_reason=? WHERE id=?",
                  (body.reason.strip(), call_id))
        notify(t, c["provider_id"], f"A client reported a problem with session #{call_id}. "
                                    "The payout is on hold while we review it.", "#/sessions")
    return call_view(call_id, u["id"])


class ReportIn(BaseModel):
    reported_id: int
    call_id: int | None = None
    reason: str = Field(min_length=3, max_length=1000)


@app.post("/api/report")
def report(body: ReportIn, request: Request):
    u = current_user(request)
    with tx() as t:
        t.execute("INSERT INTO reports (reporter_id,reported_id,call_id,reason,created_at) VALUES (?,?,?,?,?)",
                  (u["id"], body.reported_id, body.call_id, body.reason.strip(), now()))
    return {"ok": True}


# ---- Admin -----------------------------------------------------------------------
@app.get("/api/admin/overview")
def admin_overview(request: Request):
    u = current_user(request, "admin")
    disputes = [call_view(r["id"], u["id"]) for r in q("SELECT id FROM calls WHERE payout_status='disputed'")]
    suspended = [dict(r) for r in q("SELECT u.id, u.name, u.email FROM providers p JOIN users u ON u.id=p.user_id "
                                    "WHERE p.suspended=1")]
    for s in suspended:
        s["strikes"] = strikes(s["id"])
    reports = [dict(r) for r in q("""SELECT r.*, a.name reporter, b.name reported FROM reports r
              JOIN users a ON a.id=r.reporter_id JOIN users b ON b.id=r.reported_id ORDER BY r.id DESC LIMIT 50""")]
    revenue = {r["currency"]: r["s"] for r in q("SELECT currency, SUM(amount_cents) s FROM transactions "
                                                "WHERE user_id IS NULL AND kind != 'tax' GROUP BY currency")}
    tax = {r["currency"]: r["s"] for r in q("SELECT currency, SUM(amount_cents) s FROM transactions "
                                            "WHERE user_id IS NULL AND kind='tax' GROUP BY currency")}
    held = {r["client_currency"]: r["s"] for r in q("SELECT client_currency, SUM(escrow_cents) s FROM calls "
                                                    "WHERE status='booked' GROUP BY client_currency")}
    return {"disputes": disputes, "suspended": suspended, "reports": reports,
            "revenue": revenue, "tax": tax, "escrow": held}


class ResolveIn(BaseModel):
    action: str


@app.post("/api/admin/calls/{call_id}/resolve")
def admin_resolve(call_id: int, body: ResolveIn, request: Request):
    current_user(request, "admin")
    with tx() as t:
        c = t.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
        if not c or c["payout_status"] != "disputed":
            raise HTTPException(400, "No open dispute on this session")
        if body.action == "refund":
            paid = c["escrow_cents"] - c["refund_cents"]
            refund(t, c, paid, f"Dispute resolved in your favour — session #{call_id}")
            t.execute("UPDATE calls SET payout_status='refunded', refund_cents=escrow_cents WHERE id=?", (call_id,))
            notify(t, c["client_id"], f"Your report on session #{call_id} was upheld. You've been refunded.",
                   "#/wallet")
            notify(t, c["provider_id"], f"Session #{call_id} was refunded to the client after review.", "#/sessions")
        elif body.action == "release":
            release_payout(t, c, "Payout released after review")
            notify(t, c["client_id"], f"We reviewed session #{call_id} and released payment to the provider.",
                   "#/sessions")
            notify(t, c["provider_id"], f"Session #{call_id} payout released after review.", "#/wallet")
        else:
            raise HTTPException(400, "action must be refund or release")
    return {"ok": True}


@app.post("/api/admin/providers/{uid}/unsuspend")
def admin_unsuspend(uid: int, request: Request):
    current_user(request, "admin")
    with tx() as t:
        t.execute("UPDATE providers SET suspended=0 WHERE user_id=?", (uid,))
        notify(t, uid, "Your listing has been reinstated.", "#/dashboard")
    return {"ok": True}


# ---- Scheduler: no-shows, reminders, auto-end, payout release ---------------------------
def scheduler_tick():
    ts = now()
    # 1. Reminders
    for c in q("SELECT * FROM calls WHERE status='booked' AND reminded=0 AND scheduled_start-?<=?", REMINDER_S, ts):
        with tx() as t:
            t.execute("UPDATE calls SET reminded=1 WHERE id=?", (c["id"],))
            for uid in (c["client_id"], c["provider_id"]):
                notify(t, uid, f"Your {c['mode']} session #{c['id']} starts in under 15 minutes. "
                               "The room opens 5 minutes before.", f"#/room/{c['id']}")
    # 2. No-shows
    for c in q("SELECT * FROM calls WHERE status='booked' AND scheduled_start+?<=?", NO_SHOW_GRACE_S, ts):
        with tx() as t:
            c = t.execute("SELECT * FROM calls WHERE id=?", (c["id"],)).fetchone()
            if c["status"] != "booked":
                continue
            if not c["provider_joined_at"]:
                t.execute("UPDATE calls SET status='provider_no_show', ended_by='provider', ended_at=?, "
                          "end_reason=?, refund_cents=escrow_cents WHERE id=?",
                          (ts, "Provider didn't show up — full refund", c["id"]))
                refund(t, c, c["escrow_cents"], f"Full refund: provider didn't show up for session #{c['id']}")
                notify(t, c["client_id"], f"Your provider didn't join session #{c['id']}. "
                                          f"You've been fully refunded {fm(c['escrow_cents'], c['client_id'])}.", "#/wallet")
                notify(t, c["provider_id"], f"You missed booked session #{c['id']}. The client was refunded and "
                                            "this counts as a strike.", "#/sessions")
                check_suspension(t, c["provider_id"])
            else:
                t.execute("UPDATE calls SET status='client_no_show', ended_by='client', ended_at=?, end_reason=?, "
                          "total_cents=escrow_cents WHERE id=?",
                          (ts, "Client didn't show up — provider paid", c["id"]))
                hold_payout(t, c, c["escrow_cents"], 0)
                notify(t, c["client_id"], f"You missed session #{c['id']}. Per the no-show policy it isn't "
                                          "refunded.", "#/sessions")
                notify(t, c["provider_id"], f"Your client didn't show for session #{c['id']}. You'll still be "
                                            "paid.", "#/sessions")
        push_call(c["id"])
    # 3. Auto-end booked sessions when their time is up
    for c in q("SELECT * FROM calls WHERE kind='scheduled' AND status='active'"):
        if ts >= session_end_at(c):
            end_call(c["id"], "completed", "Completed", "system")
    # 4. Instant calls accepted but never connected
    for c in q("SELECT id FROM calls WHERE status='connecting' AND accepted_at+?<=?", CONNECT_TIMEOUT_S, ts):
        end_call(c["id"], "ended", "", "system")
    # 5. Release held payouts after the dispute window
    for c in q("SELECT * FROM calls WHERE payout_status='held' AND release_at<=?", ts):
        with tx() as t:
            c = t.execute("SELECT * FROM calls WHERE id=?", (c["id"],)).fetchone()
            if c["payout_status"] == "held":
                release_payout(t, c)
                notify(t, c["provider_id"], f"{fm(c['payout_cents'], c['provider_id'])} from session #{c['id']} is now in "
                                            "your balance.", "#/wallet")


async def scheduler_loop():
    while True:
        try:
            scheduler_tick()
        except Exception as e:  # keep the loop alive
            print("scheduler error:", repr(e))
        await asyncio.sleep(10)


# ---- WebSocket hub: presence, notifications, chat, WebRTC signaling -----------------
class Hub:
    def __init__(self):
        self.conns: dict[int, set[WebSocket]] = {}

    def is_online(self, uid: int) -> bool:
        return bool(self.conns.get(uid))

    async def send(self, uid: int, msg: dict):
        for ws in list(self.conns.get(uid, ())):
            try:
                await ws.send_text(json.dumps(msg))
            except Exception:
                self.conns[uid].discard(ws)


hub = Hub()


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    u = user_from_token(ws.cookies.get(COOKIE))
    if not u:
        await ws.close(code=4401)
        return
    await ws.accept()
    uid = u["id"]
    hub.conns.setdefault(uid, set()).add(ws)
    for c in q("SELECT id FROM calls WHERE provider_id=? AND status='pending'", uid):
        await hub.send(uid, {"type": "incoming", "call": call_view(c["id"], uid)})
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            call = q1("SELECT * FROM calls WHERE id=?", int(msg.get("call_id") or 0))
            if not call or uid not in (call["client_id"], call["provider_id"]):
                continue
            if msg.get("type") == "join":
                join_room(call["id"], uid)
                continue
            if call["status"] != "active":
                continue
            other = call["provider_id"] if uid == call["client_id"] else call["client_id"]
            if msg.get("type") == "chat":
                text = str(msg.get("body", "")).strip()[:2000]
                if not text:
                    continue
                with tx() as t:
                    mid = t.execute("INSERT INTO messages (call_id,sender_id,body,created_at) VALUES (?,?,?,?)",
                                    (call["id"], uid, text, now())).lastrowid
                m = dict(q1("SELECT * FROM messages WHERE id=?", mid))
                for target in (uid, other):
                    await hub.send(target, {"type": "chat", "message": m})
            elif msg.get("type") == "rtc":
                await hub.send(other, {"type": "rtc", "call_id": call["id"], "data": msg.get("data")})
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        hub.conns.get(uid, set()).discard(ws)
        if not hub.conns.get(uid):
            asyncio.create_task(grace_disconnect(uid))


async def grace_disconnect(uid: int):
    """Someone dropped off for 30s mid-session: end it, attributing it to them (refunds follow)."""
    await asyncio.sleep(30)
    if hub.is_online(uid):
        return
    for c in q("SELECT * FROM calls WHERE (client_id=? OR provider_id=?) AND status IN ('connecting','active')",
               uid, uid):
        who = "client" if uid == c["client_id"] else "provider"
        end_call(c["id"], "ended", f"The {who} disconnected", who)


# ---- Static frontend ---------------------------------------------------------------
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")
