# PinMate hosted credits backend

Cloudflare Pages project + D1 backend for PinMate's hosted (paid) provider.

- Site: `https://pinmate-store.pages.dev`
- D1 database: `pinmate-store` (`f6e49cb6-5535-4d42-aaf3-292a33d48102`)
- Deploy: `npx wrangler pages deploy store --project-name pinmate-store --branch main`

## Secrets (fill them yourself — never commit)

```powershell
cd "D:\迅雷下载\vibe coding\Chrome Extensions\pinmate-store"
npx wrangler secret put SILICONFLOW_API_KEY    # your SiliconFlow key (pinmate paid key)
npx wrangler secret put PAYPAL_CLIENT_ID       # PayPal HK developer app
npx wrangler secret put PAYPAL_CLIENT_SECRET
npx wrangler secret put PAYPAL_WEBHOOK_ID      # optional but recommended for webhook verification
```

`PAYPAL_MODE`, `PAYPAL_CURRENCY`, `STORE_ORIGIN`, model names and limits are plain vars in `wrangler.toml`.

## PayPal webhook

Configure in the PayPal developer dashboard:

```
URL: https://pinmate-store.pages.dev/api/webhook
Events: PAYMENT.CAPTURE.COMPLETED
```

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/config` | Public client id + packs (no secrets) |
| `GET /api/credits?email=&device=` | Balance, signup bonus, daily free |
| `POST /api/generate` | Quota check → relay to SiliconFlow → deduct on success |
| `POST /api/order` | PayPal order (USD) |
| `POST /api/capture` | Capture + credit + `pm_email` cookie |
| `POST /api/webhook` | Idempotent credit backstop |

## Accounting

`usage_logs` records `model`, `tokens`, `ai_cost_cny` per generation. `orders` has a unique
`paypal_order_id` so a replayed webhook never credits twice.
