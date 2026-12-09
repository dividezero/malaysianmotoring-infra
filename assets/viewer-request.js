// CloudFront Function (cloudfront-js-2.0), runs on every request to the default (page) behavior.
// Placeholders in __DOUBLE_UNDERSCORES__ are filled in by the CDK stack.
//
// 1. Bare domain -> 301 to the primary host, same path and query.
// 2. "/" -> 301 to the WordPress path ("/web/"), replacing the old JavaScript redirect.
// 3. Visitors with a WordPress login, password-post or commenter cookie get the header
//    x-wp-auth: 1, which is part of the cache key, so they never share cached pages with
//    anonymous visitors. Anonymous visitors have their cookies removed, so every anonymous
//    visitor shares one cached copy of each page.

var APEX_HOST = '__APEX_HOST__';
var PRIMARY_HOST = '__PRIMARY_HOST__';
var WP_PATH = '__WP_PATH__';

var AUTH_COOKIE = /^(wordpress_logged_in_|wordpress_sec_|wp-postpass_|comment_author_|wp-settings-)/;

function queryString(qs) {
  var parts = [];
  for (var key in qs) {
    var item = qs[key];
    if (item.multiValue) {
      for (var i = 0; i < item.multiValue.length; i++) {
        parts.push(key + (item.multiValue[i].value !== '' ? '=' + item.multiValue[i].value : ''));
      }
    } else {
      parts.push(key + (item.value !== '' ? '=' + item.value : ''));
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function redirect(location) {
  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: {
      location: { value: location },
      'cache-control': { value: 'public, max-age=3600' },
    },
  };
}

function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';

  if (APEX_HOST && host === APEX_HOST) {
    return redirect('https://' + PRIMARY_HOST + request.uri + queryString(request.querystring));
  }

  if (request.uri === '/' || request.uri === '/index.html' || request.uri === '/index.php') {
    return redirect('https://' + host + WP_PATH + '/' + queryString(request.querystring));
  }

  var authenticated = false;
  for (var name in request.cookies) {
    if (AUTH_COOKIE.test(name)) {
      authenticated = true;
      break;
    }
  }

  if (authenticated) {
    request.headers['x-wp-auth'] = { value: '1' };
  } else {
    request.cookies = {};
  }

  return request;
}
