# AWS stakeholder demo (PostOpCare-Demo)

A single-instance demo of the real stack (Postgres, Redis, API + SPA, Caddy) in AWS account
287777264122, region ap-south-1. It is not production-ready: one EC2 host, local disk storage,
fixed demo OTP (`424242`), no backups.

## Access

- URL: <https://13-232-102-180.sslip.io> (Elastic IP in an sslip.io hostname, Let's Encrypt TLS).
- The site is behind a gate. Username `demo`; the password is generated at first boot and stored in SSM:

  ```
  aws ssm get-parameter --with-decryption --region ap-south-1 \
    --name /postopcare/demo/basic-auth-password --query Parameter.Value --output text
  ```

  or `npm run aws-demo:password` (also prints the gate token used by Playwright).

- Why not plain basic auth: the API uses `Authorization: Bearer`, which would collide with it.
  Caddy asks for basic auth once, then sets a `demo_gate` cookie. API clients without a cookie jar
  can send `X-Demo-Gate: <gate-token>` instead (SSM `/postopcare/demo/gate-token`).

## Seeded logins (OTP `424242`)

| Role    | Phone         |
| ------- | ------------- |
| Admin   | +919999900101 |
| Doctor  | +919999900102 |
| Patient | +919999900103 |

The original task brief mentioned +919999900001. The seed (`apps/api/realstack/seed.ts`) actually
creates the numbers above. The Virtual Hospital comes from migration V8.

## Operate

- Redeploy after code changes: `npm run aws-demo:deploy` (builds arm64 images, pushes to ECR,
  runs `/opt/postopcare/redeploy.sh <sha>` over SSM Run Command: migrate, dbinit, seed, restart app).
- Stop / start: `npm run aws-demo:stop`, `npm run aws-demo:start`. Data survives (EBS) and the
  Elastic IP, hence the URL, is kept.
- Logs: SSM Session Manager or Run Command, then `docker logs` on the instance. No SSH port is open.
- Teardown: `npm run aws-demo:teardown` (empties the ECR repo, destroys the stack, deletes the
  `/postopcare/demo/` SSM parameters). Data on the instance is lost.
- Remote Playwright: `E2E_BASE_URL=https://<host> E2E_BASIC_PASSWORD=... E2E_GATE_TOKEN=... npx playwright test` in `e2e/`.

## Cost (approx., ap-south-1)

Running: about $19/month (t4g.small ~$14, 20 GB gp3 ~$1.6, public IPv4 ~$3.6).
Stopped: about $5/month (disk + Elastic IP). Consider an AWS Budgets alarm (for example $25/month)
with an email subscription; it is not created by the stack.

## Resources

Stack `PostOpCare-Demo`: EC2 instance, security group (80/443 only), Elastic IP and association,
instance role/profile, launch template, ECR repo `postopcare-demo`, and SSM SecureStrings under
`/postopcare/demo/` (created by the instance at first boot).
