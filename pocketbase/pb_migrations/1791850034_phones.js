/**
 * users.devices (2026-12-09): every phone he has opened the app on (Android's ids, the last one last), not just the
 * last (users.device): a ban of his phone bans them all. Hidden: superusers only. Starts with his last phone.
 */
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new JSONField({ name: "devices", hidden: true }));
  app.save(users);
  app.db().newQuery("UPDATE users SET devices = json_array(device) WHERE device != ''").execute();
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("devices");
  app.save(users);
});
