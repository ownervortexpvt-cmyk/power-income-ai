/* This app was merged into the single main website.
   This URL is kept alive (nothing deleted) and simply forwards to the main site. */
const TARGET = 'https://power-income-ai.owner-vortex-pvt.workers.dev';
export default {
  async fetch(request) {
    const u = new URL(request.url);
    return Response.redirect(TARGET + u.pathname + u.search, 302);
  }
};
