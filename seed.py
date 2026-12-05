"""Seed demo accounts for the India + US launch. Run: python seed.py   (all demo passwords: demo12345)"""
import json
import os
import time

import app as tn

DEMO_PW = "demo12345"

# name, email, category, hue, headline, bio, tags, languages, (chat, voice, video) per minute in MINOR units
# of the provider's own currency, timezone, country
PROVIDERS = [
    # ---- United States (USD) ----
    ("Dr. Maya Chen", "maya@demo.talknest", "Therapy & Wellness", 210,
     "Licensed therapist · anxiety, stress & burnout",
     "I'm a licensed clinical psychologist with 9 years of practice. I help people work through anxiety, "
     "work stress and relationship worries using CBT and mindfulness. Sessions are confidential.\n\n"
     "Note: I'm not an emergency service — if you're in crisis, please call your local emergency number.",
     "anxiety,CBT,burnout,mindfulness", "English, Mandarin", (150, 300, 450), "America/New_York", "US"),
    ("Sofia Ramirez", "sofia@demo.talknest", "Friendly Conversation", 330,
     "Bubbly, curious & a great listener — let's just talk!",
     "Bored, lonely or just want someone to chat with? I love movies, travel stories, music and silly "
     "debates. No judgement, lots of laughs. Friendly conversation only.",
     "movies,travel,music,good vibes", "English, Spanish", (80, 150, 220), "America/Los_Angeles", "US"),
    ("Kenji Ito", "kenji@demo.talknest", "Tech Help", 140,
     "Senior dev · debug your code or explain anything tech",
     "Stuck on a bug? Want a concept explained like you're five? Python, JS, React, SQL, cloud — screen-share "
     "on video and we'll sort it out.",
     "python,javascript,debugging,career switch", "English, Japanese", (100, 200, 300), "America/Los_Angeles", "US"),
    # ---- India (INR) — rates in paise: 2000 = ₹20/min ----
    ("Arjun Mehta", "arjun@demo.talknest", "Career Coaching", 30,
     "Ex-Google recruiter · resumes, interviews, salary negotiation",
     "I spent 7 years hiring engineers and PMs in Bengaluru. I'll run mock interviews, tear apart your resume "
     "(nicely), and help you negotiate the offer you deserve.",
     "interviews,resume,negotiation,tech careers", "English, Hindi", (2000, 4000, 6000), "Asia/Kolkata", "IN"),
    ("Pandit Rohan Sharma", "rohan@demo.talknest", "Astrology & Tarot", 45,
     "Vedic astrologer · 12 years · career, marriage & kundli",
     "Namaste! I read birth charts using Vedic astrology and help with questions about career, marriage, "
     "relationships and timing. Share your date, time and place of birth to begin.",
     "vedic,kundli,career,marriage", "Hindi, English", (1500, 2500, 4000), "Asia/Kolkata", "IN"),
    ("Ananya Iyer", "ananya@demo.talknest", "Friendly Conversation", 300,
     "Warm, chatty & a patient listener — talk about anything",
     "Had a long day? Want to talk cricket, films, college stress or just life? I'm here to listen and "
     "chat, no judgement. Friendly conversation only.",
     "listening,films,cricket,college life", "English, Hindi, Tamil", (1000, 1800, 2500), "Asia/Kolkata", "IN"),
]

# Weekdays 09:00–21:00, weekends 10:00–16:00 (provider's local time)
SCHEDULE_DAYS = {str(d): [[9 * 60, 21 * 60]] for d in range(5)} | {"5": [[600, 960]], "6": [[600, 960]]}


def seed_admin():
    """Create or update the admin. On a public server set ADMIN_EMAIL and ADMIN_PASSWORD;
    locally it falls back to admin@demo.talknest / demo12345."""
    tn.init_db()
    email = os.environ.get("ADMIN_EMAIL", "admin@demo.talknest")
    pw = os.environ.get("ADMIN_PASSWORD") or DEMO_PW
    with tn.tx() as c:
        if c.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone():
            c.execute("UPDATE users SET pw_hash=?, role='admin' WHERE email=?", (tn.hash_pw(pw), email))
        else:
            c.execute("INSERT INTO users (email,pw_hash,name,role,balance_cents,created_at,currency,country) "
                      "VALUES (?,?,?,?,0,?,?,?)", (email, tn.hash_pw(pw), "TalkNest Admin", "admin", int(time.time()), "USD", "US"))


def main():
    tn.init_db()
    t0 = int(time.time())
    with tn.tx() as c:
        for name, email, cat, hue, headline, bio, tags, langs, (rc, rv, rvid), tz, cc in PROVIDERS:
            if c.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone():
                continue
            uid = c.execute("INSERT INTO users (email,pw_hash,name,role,created_at,currency,country) "
                            "VALUES (?,?,?,?,?,?,?)", (email, tn.hash_pw(DEMO_PW), name, "provider", t0,
                                                       tn.COUNTRY_CURRENCY[cc], cc)).lastrowid
            c.execute("""INSERT INTO providers (user_id,headline,bio,category,tags,languages,avatar_hue,
                         rate_chat,rate_voice,rate_video,listing_paid,schedule,country) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)""",
                      (uid, headline, bio, cat, tags, langs, hue, rc, rv, rvid,
                       json.dumps({"tz": tz, "days": SCHEDULE_DAYS}), cc))
        for email, name, role, bal, cur, cc in (
                ("client@demo.talknest", "Demo Client (US)", "client", 50_00, "USD", "US"),
                ("client.in@demo.talknest", "Demo Client (India)", "client", 1000_00, "INR", "IN"),
                ):
            if not c.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone():
                c.execute("INSERT INTO users (email,pw_hash,name,role,balance_cents,created_at,currency,country) "
                          "VALUES (?,?,?,?,?,?,?,?)", (email, tn.hash_pw(DEMO_PW), name, role, bal, t0, cur, cc))
    seed_admin()
    print("Seeded. Log in with any *@demo.talknest email, password:", DEMO_PW)


if __name__ == "__main__":
    main()
