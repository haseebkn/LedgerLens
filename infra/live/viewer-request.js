// Only attach this function to /live/* and /api/* on the Free distribution.
function handler(event) {
  var r = event.request;
  var path = r.uri;
  var method = r.method;
  var get = method === "GET";
  var post = method === "POST";
  r.querystring = {};
  delete r.headers.range;
  if ((get || method === "HEAD") &&
      /^\/live\/(index\.html|favicon\.svg|assets\/index-[a-zA-Z0-9_-]+\.(css|js))?$/.test(path)) {
    if (path === "/live/") r.uri = "/live/index.html";
    return r;
  }
  if (get && /^\/api\/(health|ready|auth\/config|rows\/computed_(clients|review)_[0-9a-f]{16})$/.test(path)) return r;
  if (post && (path === "/api/chat" || path === "/api/auth/demo")) {
    var hash = r.headers["x-amz-content-sha256"];
    var length = r.headers["content-length"];
    if (hash && /^[a-f0-9]{64}$/.test(hash.value) &&
        ((!length && path === "/api/auth/demo") || (length && Number(length.value) <= 1024))) return r;
    return {statusCode: 400, statusDescription: "Bad Request"};
  }
  return {statusCode: 404, statusDescription: "Not Found"};
}
