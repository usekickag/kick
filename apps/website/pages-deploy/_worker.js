export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === "/api/waitlist") {
      return env.WAITLIST.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
