/**
 * users.ads (2026-12-17): what his ads gave him (src/ads.ts): Watch & Earn's day and when he took it, the streak saves
 * and no-ad days used this month, the coin videos watched today. Only the game server writes it.
 */
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new JSONField({ name: "ads", maxSize: 2000 }));
  app.save(users);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("ads");
  app.save(users);
});
