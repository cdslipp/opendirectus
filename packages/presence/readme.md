# @directus/presence

Who else is on a page or in a field, in the browser. A small client for Directus' collaborative editing WebSocket (the
"Presence" section of [NETWORK_NODES.md](../../NETWORK_NODES.md)), with no framework and no runtime dependencies.

```ts
import { createPresence } from '@directus/presence';

const presence = createPresence({ url: 'https://cms.example.org', token: () => accessToken() });
const room = presence.room('shows', showId); // or room('shows', null): who is on the shows page

const unsubscribe = room.subscribe(({ members }) => {
	// [{ uid, user: { id, name, initials }, color, focus: 'title' | null, self }]
});

input.addEventListener('focus', () => room.focus('title'));
input.addEventListener('blur', () => room.blur());

unsubscribe(); // the last subscriber leaving leaves the room
presence.close(); // signing out
```

- **One socket** per `createPresence`. It authenticates with the access token, answers Directus' pings, replaces an
  expired token in place, and reconnects with a delay doubling from 1 to 30 seconds, rejoining its rooms.
- **Signed out:** when `token` gives `null` no socket is opened, rooms stay empty, and the next subscribe asks again.
- **Names:** Directus sends user ids only, so each user is fetched once from `/users/:id?fields=first_name,last_name`.
  Email addresses are never asked for. A user without a name, or one you may not read, is "Member" (`M`). A member on
  another node isn't looked up: they show under the display name that node sent, else "Member".
- **Colours:** Directus picks one per member and room; `color` is its CSS value from the exported `PRESENCE_COLORS`.
- **Focus** is exclusive in Directus: one member per field. While someone else is in your field your focus is held back,
  and claimed when they leave it. That holds between the clients of one node; a member on another node (shared over
  `directus/presence/0`) doesn't hold yours back.
- **Errors** Directus reports go to `onError`. They don't name a room, so a refused room just stays empty.

## What Directus needs

- `WEBSOCKETS_ENABLED=true`, `WEBSOCKETS_COLLAB_ENABLED` left on, and `WEBSOCKETS_REST_AUTH` as `handshake` (the
  default) or `public`.
- The project setting `collaborative_editing_enabled` (off by default).
- To join an item's room, read access to the item; for a collection room, any read access to the collection.
- To focus a field, read **and** update access to that field.
- To show names, read access to `id`, `first_name` and `last_name` of `directus_users`.
