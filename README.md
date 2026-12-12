# malaysianmotoring-infra

AWS CDK app for the new home of `www.malaysianmotoring.com/web/`: a separate stack from the old EC2, so the old server keeps running untouched until cutover.

```
Visitors ──https──> CloudFront ──http + secret header──> EC2 (Ubuntu LTS, Nginx, PHP-FPM 8.4)
                      │  caches pages for anonymous visitors          │
                      │  /web/wp-content/uploads/* (optional) ──> S3  └──> RDS MySQL 8.4 (private subnets)
```

| Piece | Default | Change in |
| --- | --- | --- |
| Region | `ap-southeast-1` (Singapore) | `lib/config.ts` → `region` |
| Web server | 1 × `t4g.small` (Graviton), Ubuntu 24.04, 30 GiB gp3, PHP 8.4 via the ondrej PPA | `instanceType`, `ubuntuRelease`, `phpVersion` |
| Database | RDS MySQL 8.4, `db.t4g.micro`, 20 GiB gp3 (grows to 100), single-AZ, 7-day backups, deletion protection | `dbInstanceType`, `dbMultiAz`, … |
| CDN | CloudFront, price class 200 (includes Asia), anonymous pages cached 300 s | `priceClass`, `pageCacheSeconds` |
| Media | S3 bucket created; uploads served from the server's disk until you switch on `uploadsOnS3` | `uploadsOnS3` |
| Backups | Daily AWS Backup of the server, kept 14 days; RDS automated backups | `serverBackupRetentionDays`, `dbBackupRetentionDays` |
| Alarms | Auto-recover/reboot on failed status checks; CPU, CPU credits, DB storage and CPU → SNS topic | `alarmEmail` |

No NAT gateway, no load balancer and no Redis, to keep the monthly bill small. The web server is reached only through CloudFront (security group allows only CloudFront's origin-facing IP list, and Nginx requires a secret header) and administered with SSM Session Manager (no SSH port open).

## How URLs are kept

- WordPress stays in `/web/`, the database is copied as is, so every post, category, tag, feed and media URL is unchanged.
- A CloudFront Function answers `/` with a **301** to `/web/` (replacing today's JavaScript redirect) and, once the bare domain is attached, 301s `malaysianmotoring.com/*` to `www.malaysianmotoring.com/*`.
- A `robots.txt` pointing at `/web/sitemap.xml` is created on the server.

## Caching rules

| Path | Cached? |
| --- | --- |
| Pages (default) | Yes for anonymous visitors (cookies stripped). Visitors with a login, password-post or commenter cookie get `x-wp-auth: 1`, a separate cache key, and Nginx answers them with `no-store`. |
| `/web/wp-admin/*`, `wp-login.php`, `wp-json/*`, `wp-cron.php`, `wp-comments-post.php`, `xmlrpc.php` | Never |
| `/web/wp-content/*`, `/web/wp-includes/*` | Yes, `?ver=` is part of the key |

Nginx replaces the `no-store` headers the old site sends on every page with `public, s-maxage=<pageCacheSeconds>` for anonymous GETs. `xmlrpc.php` is blocked in Nginx; remove that block if Jetpack's connection needs it.

## Prerequisites

- Node.js 20+ and AWS credentials for the target account (`aws configure sso` or similar).
- `npm ci`
- Once per account/region: `npx cdk bootstrap aws://<account>/ap-southeast-1` (and `us-east-1` if you use the certificate stack).

## Deploy

```bash
npm ci
npx cdk synth                 # first run does lookups (AZs, CloudFront prefix list, Ubuntu AMI)
git add cdk.context.json      # commit the lookups so the server AMI stays pinned
npx cdk diff
npx cdk deploy MalaysianMotoring
```

The stack has termination protection, the instance has API termination protection, and the database has deletion protection with a final snapshot.

### Custom domain (staging first)

1. In `lib/config.ts` set `createCertificateFor: ['staging.malaysianmotoring.com', 'www.malaysianmotoring.com', 'malaysianmotoring.com']` and run `npx cdk deploy MalaysianMotoring-Certificate`. Add the validation CNAMEs it shows at your DNS host; the deploy completes when they resolve.
2. Put the output ARN in `certificateArn`, set `domainNames: ['staging.malaysianmotoring.com']`, deploy, and point a `staging` CNAME at the `CloudFrontDomain` output.
3. At cutover, change `domainNames` to `['www.malaysianmotoring.com', 'malaysianmotoring.com']` (remove staging from the old distribution first if needed), deploy, then move DNS.

## Migrate the site

1. **Back up the old server first** (EBS snapshot/AMI), then on the old box:
   ```bash
   cd /var/www/html/web            # wherever WordPress lives
   sudo tar czf /tmp/site.tar.gz .
   mysqldump --single-transaction --default-character-set=utf8mb4 --routines --triggers <dbname> | gzip > /tmp/db.sql.gz
   ```
2. Upload both to `s3://<MediaBucketName>/migration/` (files there expire after 90 days).
3. Connect to the new server (`WebServerConnect` output), copy `scripts/import-site.sh` over, and run:
   ```bash
   sudo bash import-site.sh <MediaBucketName> <DatabaseSecretArn> https://staging.malaysianmotoring.com/web
   ```
   The third argument (staging only) sets `WP_HOME`/`WP_SITEURL` in `wp-config.php` so the copy doesn't redirect to the live site. The database is never search-replaced. The script also rotates salts, which logs everyone out.
4. On staging, upgrade with WP-CLI as `www-data`: core → Enfold (needs the ThemeForest licence) → plugins. Remove abandoned plugins (Background Manager, probably SKT Skill Bar), replace Universal Analytics with GA4.
5. Test: home, posts, categories, Enfold layouts, AdRotate ads, search, feeds, `/web/sitemap.xml`, login, media upload. Then crawl the full URL list against staging and compare status codes.
6. Check that anonymous pages are cacheable: `curl -sI https://staging.malaysianmotoring.com/web/` should show `cache-control: public…`, **no `set-cookie`**, and `x-cache: Hit from cloudfront` on the second request. The old site sends a PHP session cookie on every page (`Expires: 1981` header); find the plugin that starts it and remove it before cutover.
7. Cutover: lower DNS TTL to 300 s 48 h ahead, freeze content, repeat steps 1–3 without the staging URL, attach the real domain names, switch DNS. Keep the old EC2 stopped (not terminated) for 2–4 weeks as rollback.

## Moving to S3 media later

Sync `wp-content/uploads/` to `s3://<bucket>/web/wp-content/uploads/`, configure an offload plugin to use that bucket and prefix, set `uploadsOnS3: true`, and deploy. URLs stay the same; CloudFront serves them from S3.

## Scaling out later

Turn on `uploadsOnS3`, build an AMI or launch template from the server, put an ALB + Auto Scaling group in front, and point CloudFront's default origin at the ALB. Add ElastiCache (Redis/Valkey) for the object cache and `dbMultiAz: true` when traffic justifies it.

## Known limits

- CloudFront → server traffic is plain HTTP, limited to CloudFront's IP ranges by the security group and checked with the secret header. Switching to an HTTPS origin needs a certificate on the server (or an ALB).
- Changing the server setup script does not re-run it on an existing instance (user data runs at first boot). Re-run `sudo bash /var/lib/cloud/instance/user-data.txt` (the script is safe to re-run) or replace the instance.
- CloudFront metrics live in `us-east-1`, so no CloudFront alarm is created here.
