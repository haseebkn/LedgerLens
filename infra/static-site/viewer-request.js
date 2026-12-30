// Keep arbitrary URLs, partial requests and cache-busting queries off S3.
// The distribution only serves the single, fully self-contained demo.
function handler(event) {
  var request = event.request;
  if (request.uri !== "/" && request.uri !== "/index.html") {
    return { statusCode: 404, statusDescription: "Not Found" };
  }
  request.uri = "/index.html";
  request.querystring = {};
  delete request.headers.range;
  return request;
}
