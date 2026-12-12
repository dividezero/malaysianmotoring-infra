#!/bin/bash
# First-boot setup for the WordPress web server (Ubuntu LTS, arm64).
# Placeholders are filled in by the CDK stack:
#   __REGION__ __PHP_VERSION__ __WP_PATH__ __ORIGIN_SECRET_ARN__ __PAGE_CACHE_SECONDS__
#   __NGINX_SITE_B64__
# The script is safe to re-run.
set -euxo pipefail
exec > >(tee -a /var/log/mm-setup.log) 2>&1

export DEBIAN_FRONTEND=noninteractive
REGION="__REGION__"
PHP="__PHP_VERSION__"
WP_PATH="__WP_PATH__"

# --- Packages -----------------------------------------------------------------
apt-get update
apt-get install -y software-properties-common ca-certificates curl unzip jq gnupg
add-apt-repository -y ppa:ondrej/php
apt-get update
apt-get install -y \
  nginx \
  "php${PHP}-fpm" "php${PHP}-mysql" "php${PHP}-curl" "php${PHP}-gd" "php${PHP}-intl" \
  "php${PHP}-mbstring" "php${PHP}-xml" "php${PHP}-zip" "php${PHP}-bcmath" "php${PHP}-imagick" \
  "php${PHP}-opcache" "php${PHP}-redis" \
  mysql-client unattended-upgrades

# AWS CLI v2 (used to read secrets and fetch migration files from S3)
if ! command -v aws >/dev/null; then
  snap install aws-cli --classic
fi

# WP-CLI
if ! command -v wp >/dev/null; then
  curl -fsSL -o /usr/local/bin/wp https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar
  chmod +x /usr/local/bin/wp
fi

# --- Automatic security updates -------------------------------------------------
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

# --- PHP ------------------------------------------------------------------------
cat >"/etc/php/${PHP}/fpm/conf.d/90-wordpress.ini" <<'EOF'
memory_limit = 256M
upload_max_filesize = 64M
post_max_size = 64M
max_execution_time = 120
expose_php = Off
opcache.enable = 1
opcache.memory_consumption = 128
opcache.max_accelerated_files = 20000
opcache.validate_timestamps = 1
opcache.revalidate_freq = 60
EOF

# Small instance: keep the PHP worker pool modest so MySQL client + PHP fit in RAM.
POOL="/etc/php/${PHP}/fpm/pool.d/www.conf"
sed -i 's/^pm = .*/pm = dynamic/' "$POOL"
sed -i 's/^pm.max_children = .*/pm.max_children = 10/' "$POOL"
sed -i 's/^pm.start_servers = .*/pm.start_servers = 3/' "$POOL"
sed -i 's/^pm.min_spare_servers = .*/pm.min_spare_servers = 2/' "$POOL"
sed -i 's/^pm.max_spare_servers = .*/pm.max_spare_servers = 4/' "$POOL"
sed -i 's/^;\?pm.max_requests = .*/pm.max_requests = 500/' "$POOL"

# --- Site files -------------------------------------------------------------------
mkdir -p "/var/www/site${WP_PATH}"
if [ ! -e "/var/www/site${WP_PATH}/index.php" ] && [ ! -e "/var/www/site${WP_PATH}/index.html" ]; then
  echo "New MalaysianMotoring server is up. Site not imported yet." >"/var/www/site${WP_PATH}/index.html"
fi
if [ ! -e /var/www/site/robots.txt ]; then
  cat >/var/www/site/robots.txt <<EOF
User-agent: *
Disallow: ${WP_PATH}/wp-admin/
Allow: ${WP_PATH}/wp-admin/admin-ajax.php

Sitemap: https://www.malaysianmotoring.com${WP_PATH}/sitemap.xml
EOF
fi
chown -R www-data:www-data /var/www/site

# --- Nginx ------------------------------------------------------------------------
echo "__NGINX_SITE_B64__" | base64 -d >/etc/nginx/sites-available/wordpress
ln -sf /etc/nginx/sites-available/wordpress /etc/nginx/sites-enabled/wordpress
rm -f /etc/nginx/sites-enabled/default

# Only requests carrying CloudFront's secret header are served.
ORIGIN_SECRET=$(aws secretsmanager get-secret-value --region "$REGION" \
  --secret-id "__ORIGIN_SECRET_ARN__" --query SecretString --output text)
umask 077
cat >/etc/nginx/conf.d/origin-secret.conf <<EOF
map \$http_x_origin_verify \$mm_origin_ok {
    default 0;
    "${ORIGIN_SECRET}" 1;
}
EOF
umask 022
chmod 640 /etc/nginx/conf.d/origin-secret.conf
chown root:www-data /etc/nginx/conf.d/origin-secret.conf

nginx -t
systemctl enable --now "php${PHP}-fpm" nginx
systemctl reload "php${PHP}-fpm" nginx

# --- WordPress cron from the system, not on page views ----------------------------
cat >/etc/cron.d/wordpress <<EOF
*/5 * * * * www-data [ -f /var/www/site${WP_PATH}/wp-config.php ] && /usr/local/bin/wp --path=/var/www/site${WP_PATH} cron event run --due-now --quiet >/dev/null 2>&1
EOF

echo "Setup finished at $(date -Is)"
