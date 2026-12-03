/**
 * Anti-cheat: nobody writes in his clan's chat or a group's while another of its members is in his game room (as between
 * friends). clan_room_mates, group_room_mates: the members sharing their room with another member now (views, empty but
 * during such games; nobody reads them). The game server's own lines (flames, announcements, polls) it refuses itself.
 */
const CLAN = " && @request.auth.clan_room_mates_via_user.clan != @request.body.clan";
const GROUP = " && @request.auth.group_room_mates_via_user.group != @request.body.group";

migrate((app) => {
  app.save(new Collection({
    type: "view",
    name: "clan_room_mates",
    viewQuery: `
      SELECT m.id, m.user, m.clan
      FROM clan_members m
      JOIN users a ON a.id = m.user
      WHERE a.room != '' AND EXISTS (
        SELECT 1 FROM clan_members o JOIN users b ON b.id = o.user
        WHERE o.clan = m.clan AND o.user != m.user AND b.room = a.room
      )`,
  }));
  app.save(new Collection({
    type: "view",
    name: "group_room_mates",
    viewQuery: `
      SELECT m.id, m.user, m.\`group\`
      FROM group_members m
      JOIN users a ON a.id = m.user
      WHERE a.room != '' AND m.invited = 0 AND EXISTS (
        SELECT 1 FROM group_members o JOIN users b ON b.id = o.user
        WHERE o.\`group\` = m.\`group\` AND o.user != m.user AND o.invited = 0 AND b.room = a.room
      )`,
  }));
  for (const [name, rule] of [["clan_messages", CLAN], ["group_messages", GROUP]]) {
    const lines = app.findCollectionByNameOrId(name);
    lines.createRule += rule;
    app.save(lines);
  }
}, (app) => {
  for (const [name, rule] of [["clan_messages", CLAN], ["group_messages", GROUP]]) {
    const lines = app.findCollectionByNameOrId(name);
    lines.createRule = lines.createRule.replace(rule, "");
    app.save(lines);
  }
  for (const name of ["clan_room_mates", "group_room_mates"]) app.delete(app.findCollectionByNameOrId(name));
});
