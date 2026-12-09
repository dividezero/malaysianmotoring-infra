#!/bin/bash
# Import the WordPress site from the old server into the new one.
# Run ON THE NEW SERVER (via SSM Session Manager) as root:
#
#   sudo bash import-site.sh <bucket> <db-secret-arn> [site-url-override]
#
# Expects two files uploaded beforehand to s3://<bucket>/migration/ :
#   site.tar.gz  - a tarball of the old WordPress folder, taken from inside the folder
#                  (e.g. on the old box: cd /var/www/html/web && sudo tar czf /tmp/site.tar.gz .)
#   db.sql.gz    - mysqldump of the old database:
#                  mysqldump --single-transaction --default-character-set=utf8mb4 \
#                    --routines --triggers <dbname> | gzip > /tmp/db.sql.gz
#
# site-url-override: for staging only, e.g. https://staging.malaysianmotoring.com/web
#   Sets WP_HOME/WP_SITEURL in wp-config.php so the copy does not redirect to the live site.
#   The database itself is never search-replaced, so production URLs stay identical.
set -euo pipefail

BUCKET="${1:?bucket name required}"
DB_SECRET_ARN="${2:?database secret ARN required}"
SITE_URL_OVERRIDE="${3:-}"
WP_PATH="${WP_PATH:-/web}"
SITE_DIR="/var/www/site${WP_PATH}"
REGION=$(curl -s -H "X-aws-ec2-metadata-token: $(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')" http://169.254.169.254/latest/meta-data/placement/region)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "==> Downloading migration files"
aws s3 cp "s3://${BUCKET}/migration/site.tar.gz" "$WORK/site.tar.gz" --region "$REGION"
aws s3 cp "s3://${BUCKET}/migration/db.sql.gz" "$WORK/db.sql.gz" --region "$REGION"

echo "==> Reading database credentials"
SECRET=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$DB_SECRET_ARN" --query SecretString --output text)
DB_HOST=$(echo "$SECRET" | jq -r .host)
DB_PORT=$(echo "$SECRET" | jq -r .port)
DB_USER=$(echo "$SECRET" | jq -r .username)
DB_PASS=$(echo "$SECRET" | jq -r .password)
DB_NAME=$(echo "$SECRET" | jq -r '.dbname // "wordpress"')

MYCNF="$WORK/my.cnf"
umask 077
cat >"$MYCNF" <<EOF
[client]
host=${DB_HOST}
port=${DB_PORT}
user=${DB_USER}
password=${DB_PASS}
default-character-set=utf8mb4
EOF
umask 022

echo "==> Importing database into ${DB_NAME} on ${DB_HOST}"
mysql --defaults-extra-file="$MYCNF" -e "CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
gunzip -c "$WORK/db.sql.gz" | mysql --defaults-extra-file="$MYCNF" "$DB_NAME"

echo "==> Unpacking site files into ${SITE_DIR}"
if [ -e "$SITE_DIR/wp-config.php" ]; then
  mv "$SITE_DIR" "${SITE_DIR}.previous-$(date +%Y%m%d%H%M%S)"
fi
rm -f "$SITE_DIR/index.html"
mkdir -p "$SITE_DIR"
tar xzf "$WORK/site.tar.gz" -C "$SITE_DIR"

echo "==> Pointing wp-config.php at the new database"
WP="wp --path=${SITE_DIR} --allow-root --skip-plugins --skip-themes"
$WP config set DB_HOST "${DB_HOST}:${DB_PORT}"
$WP config set DB_NAME "$DB_NAME"
$WP config set DB_USER "$DB_USER"
$WP config set DB_PASSWORD "$DB_PASS" --quiet
$WP config set DB_CHARSET utf8mb4
$WP config set DISALLOW_FILE_EDIT true --raw
$WP config set DISABLE_WP_CRON true --raw
$WP config set WP_DEBUG false --raw
$WP config set WP_DEBUG_LOG true --raw
$WP config shuffle-salts

if [ -n "$SITE_URL_OVERRIDE" ]; then
  echo "==> Staging override: WP_HOME/WP_SITEURL = ${SITE_URL_OVERRIDE}"
  $WP config set WP_HOME "$SITE_URL_OVERRIDE"
  $WP config set WP_SITEURL "$SITE_URL_OVERRIDE"
else
  $WP config delete WP_HOME 2>/dev/null || true
  $WP config delete WP_SITEURL 2>/dev/null || true
fi

echo "==> Fixing ownership and permissions"
chown -R www-data:www-data /var/www/site
find "$SITE_DIR" -type d -exec chmod 755 {} +
find "$SITE_DIR" -type f -exec chmod 644 {} +
chmod 640 "$SITE_DIR/wp-config.php"

echo "==> Summary"
$WP core version || true
$WP option get home || true
$WP option get permalink_structure || true
$WP post list --post_type=post --post_status=publish --format=count || true
echo "Done. Next: update core, theme and plugins on staging (see README)."
