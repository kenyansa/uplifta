// Runs in CloudFront. An app draws every page itself, so any address without a
// file extension gets its one page.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- CloudFront calls it
function handler(/** @type {{ request: { uri: string } }} */ event) {
  const request = event.request;
  const name = request.uri.slice(request.uri.lastIndexOf("/") + 1);
  if (!name.includes(".")) request.uri = "/index.html";
  return request;
}
