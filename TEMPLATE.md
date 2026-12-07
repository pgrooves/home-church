# The app template, the plan

Home Church is live, approved on the App Store and Google Play, and used by
about 400 people. This is the plan for turning it into a template that
churches, ministries, nonprofits and other organizations can have an app
built from. Home Church is the engine, not the look: each client gets its
own structure, wording and style.

Nothing here changes Home Church. The template lives in its own private repo,
`org-app-template`, and Home Church stays exactly as it is.

## The rules

- **Everything free.** No subscription anywhere. The only costs that can't be
  avoided are the client's own: Apple's $99 a year (or $0 with the nonprofit
  fee waiver), Google Play's $25 once, per-sale fees if they sell things, and
  a paid Claude plan only if the client wants to run commands themselves.
- **Each client owns their accounts** (Supabase, Gmail, Apple, Google Play,
  Firebase) from day one and invites Trey in. Apple rejects template apps not
  submitted by the organization itself (guideline 4.2.6), and these accounts
  are hard to move later.
- **Mockups never touch a database.** Trey's Supabase free plan has both
  projects in use, and a prospect's mockup must never read or write Home
  Church's live project.
- **Anything an AI writes waits for an admin to approve it.**
- **`pgrooves/home-church` stays public.** Making it private takes GitHub
  Pages down, and with it video in every installed app (`embed.html`), the
  cafe return page and the legal links both stores require.

## The two commands

**`/new-mockup <website>`** plus a sentence on who they serve. Reads their
site, picks the nearest organization type, renames and reorders the pages to
fit, styles it to their brand (colours, fonts, corners, photo style, the
order of Home), fills it with their real content as sample data, renders
phone-size screenshots and sends the link. It adds a folder inside the
template repo. No new repo, no database. If their site can't be read, three
or four screenshots of it work too.

**`/new-client <name>`** once they say yes. Creates a private repo from the
template, moves their mockup in as real starting data, strips the demo-only
parts, writes their account checklist and pushes. Trey then connects
Cloudflare Pages to it (about two minutes on a phone).

## Organization types

| Type | Centres on |
|---|---|
| Church | Today's Home Church |
| Teaching ministry | Library, courses, where they're speaking |
| Nonprofit | Events, volunteering, updates, donate |
| Business | Services, booking, updates |

Each type picks which pages are on, what they're called and how Home is laid
out. Each client gets tweaks on top.

The first test case is a traveling minister who disciples parents: their
teaching becomes the Library (from Listen), parent courses come from the
weekly guides, Family at home comes from HomeKids, Where I'm speaking from
the Cal tab, and Invite me to speak from the contact form.

## Modules

Announcements, calendar with subscribe link, media library, weekly guide,
groups, journal, contact form, kids or family, push notifications, admin and
edit mode, demo mode. Optional, with per-sale fees: ordering and give. Each
is a switch, the way `cafe_on` is today.

## Automations, all free

1. **Email in.** A dedicated Gmail inbox the client forwards their newsletter
   to; Gemini drafts announcements and dates (`newsletter-intake`). Hotmail
   and Outlook can only forward into it, because Microsoft turned off app
   passwords for mail readers.
2. **Email out.** Gmail with an app password, about 500 a day. Resend only
   once the client owns a domain. A weekly digest built from approved
   announcements and events, with an unsubscribe link.
3. **Calendar.** Out: the existing subscribe feed. In: read the client's
   public Google Calendar feed every 20 minutes.
4. **Video, podcast and blog.** YouTube and podcast RSS feeds, no keys.
5. **Social.** Instagram and TikTok, already built. Official feeds, never
   scraping.
6. **Google Sheets as the admin panel**, the way `homekids-drive` works.
7. **Website boxes.** "Upcoming events" and "Latest announcements" that paste
   into Squarespace, Wix or WordPress and refresh on their own.
8. **Recording to everything.** One talk becomes a summary, a guide, a
   newsletter blurb and captions, as drafts. Gemini and Groq free tiers.
   Gemini's free tier lets Google use what it is sent, so private things
   like prayer requests stay out of it.

The scheduler is `pg_cron` inside Supabase plus GitHub Actions.

## The steps

1. **Create the template repo** (`org-app-template`, private) with Home
   Church's history, so Home Church fixes can be merged in later.
2. **Pull the church out of the code** into a `client/` folder:
   `client.json` (name, colours, fonts, wording, Supabase address, app ID,
   pages on), logo, icons, splash, legal pages. A template `CLAUDE.md` and
   slash commands that read from it. Android builds only when asked, so
   private build minutes aren't spent.
3. **Demo mode reads everything from the sample file**, never from a live
   project.
4. **One starter database**: the 102 migrations folded into one file.
5. **Rebuild Home Church as client #1** in demo mode, to prove it.
6. **`/new-mockup` and `/new-client`.**
7. **The first real mockup**: the traveling minister.

## Free limits to know

| Service | Free |
|---|---|
| GitHub | Unlimited repos; 2,000 build minutes a month across private repos (an Android build is about 5) |
| Cloudflare Pages | Unlimited sites, 500 builds a month |
| Supabase | 2 projects per account, 500 MB, pauses after a week with no visitors |
| Gmail sending | About 500 a day |

## What a client creates

**Everyone:** a sender Gmail and an intake Gmail (each with 2-Step
Verification and an app password), a Supabase account with Trey invited, a
Gemini key, a Groq key, and their logo, colours, photos, times and wording.

**App Store:** a D-U-N-S number (free, takes 1 to 2 weeks, start first), an
Apple Developer account in the organization's name with Trey as Admin, and
two Hotmail or Outlook addresses for the reviewer.

**Google Play:** an organization account (personal accounts need a 14 day,
12 tester trial) and a Firebase project.

**Only if used:** Instagram Professional plus a Meta developer app, a public
Google Calendar, YouTube or podcast links, a shared Google Sheet, Square.

Before a client's first App Store build, settle their web address for good.
Installed apps play video through `embed.html` at that address.
