// Runs in CloudFront. Staff need Uplifta's realm and the files of its pages.
// Keycloak's administration, its master realm and all else stay unreachable.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- CloudFront calls it
function handler(/** @type {{ request: { uri: string } }} */ event) {
  const uri = event.request.uri;
  const allowed = uri.startsWith("/realms/uplifta/") || uri.startsWith("/resources/");
  // An encoded or doubled part could mean another path to Keycloak than to us.
  const plain = !/%|\\|;|\/\/|\/\.\.?(\/|$)/.test(uri);
  if (allowed && plain) return event.request;
  return { statusCode: 404, statusDescription: "Not Found" };
}
