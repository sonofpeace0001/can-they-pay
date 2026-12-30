# can-they-pay

Your buy button works, the checkout opens, and no money ever arrives, because one setting is still on test. `can-they-pay` is a small skill for coding agents that looks for that before your buyers do.

## Use it

Download it, then copy the skill into your agent's skills folder. These commands use Claude Code's folder.

macOS or Linux:

```bash
git clone https://github.com/sonofpeace0001/can-they-pay
mkdir -p ~/.claude/skills && cp -r can-they-pay/skills/can-they-pay ~/.claude/skills/
```

Windows PowerShell:

```powershell
git clone https://github.com/sonofpeace0001/can-they-pay
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse can-they-pay\skills\can-they-pay "$HOME\.claude\skills\"
```

Then ask your agent:

> Can people pay me on https://yoursite.com?

Or run the script yourself, with Node 18 or newer and no installs:

```bash
node skills/can-they-pay/scripts/check.mjs site https://yoursite.com
node skills/can-they-pay/scripts/check.mjs code path/to/project
node skills/can-they-pay/scripts/check.mjs link https://buy.stripe.com/test_example
```

## What you get

A forgotten test link on a pricing page looks like this:

```
FIX BEFORE YOU TAKE MONEY (1)
  x Stripe test checkout address
    https://yoursite.com/pricing  buy.stripe.com/test_9AQ
```

## What it looks for

| Provider | Test keys | Test checkout links | Sandbox addresses and switches |
|---|---|---|---|
| Stripe | yes | yes | yes |
| Polar | no, the key does not show it | yes | yes |
| Whop | no, the keys look identical | yes | yes |
| Paddle | yes | yes | yes |
| PayPal | no | yes | yes |

Paystack keys share Stripe's `pk_test_` shape, so they are caught too. Secret keys sitting in public pages or in code are reported for Stripe, Paddle and Polar.

## What it cannot do

- It cannot prove that a payment works. Only a real payment does that.
- It cannot see your hosting settings, webhooks or payouts.
- It cannot press Buy. If your server creates the checkout, the script says "nothing confirmed" and your agent (or you) has to click and check the address. That is step 3 of the skill.
- It does not know Lemon Squeezy, Gumroad, Flutterwave or Razorpay, or Stripe test links on your own domain.
- It reads up to 5 pages and 30 of your own scripts.

## Your data

The script runs on your computer. It never opens `.env` files and never prints a key beyond its prefix. It sends requests only to the site you name. If you add `--render` and set `CONTEXT_DEV_API_KEY`, the pages it reads are also loaded through [Context](https://context.dev) so that text added by scripts is visible (about 1 credit a page).

## Test

```bash
node --test
```

## Related tools

[goshipit](https://github.com/Capta1nRaj/goshipit) audits a whole codebase before deploy, including hardcoded test keys. The [go-live skill](https://github.com/whawkinsiv/solo-founder-skills) is a wider launch checklist. `can-they-pay` does one job: your live site and your click, not only your code.

## License

MIT
