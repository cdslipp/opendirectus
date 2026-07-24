Perform CRUD operations on Directus Permissions.

A permission grants a single `action` on a single `collection`, and always belongs to a **policy** (`policy` field). Permissions have no effect until their policy is attached to a role or user via the `access` tool.

<access_control_model>

Directus access control is a graph. To grant access you almost always work top-down:

1. `policies` — create a policy (a reusable bundle of permissions)
2. `permissions` — attach rules to that policy (this tool)
3. `access` — attach the policy to a `role` or `user`

```
permissions ──▶ policies ──▶ access ──▶ roles / users
```

Admins bypass permission checks entirely, so admin policies need no permission rows. </access_control_model>

<actions>

- `create`: Add new permission rules
- `read`: Retrieve permissions (by numeric `keys`, or all)
- `update`: Modify existing permissions (each item requires its numeric `id`)
- `delete`: Remove permissions by numeric `keys` </actions>

<permission_structure>

```json
{
	"policy": "6a1b...uuid", // Policy this permission belongs to (required)
	"collection": "articles", // Collection the rule applies to
	"action": "read", // One of: create, read, update, delete, share
	"fields": ["*"], // Allowed fields, or ["*"] for all, or null
	"permissions": {}, // Filter rule that rows must match to be accessible (item-level)
	"validation": {}, // Filter rule that submitted data must satisfy (create/update)
	"presets": null // Default values applied to created/updated items
}
```

- `action` is the permission's own verb and is separate from the tool's top-level `action`.
- `fields`: array of field names, `["*"]` for all fields, or `null` for none.
- `permissions` / `validation`: standard Directus filter objects. Use `null` or `{}` for no restriction.
  </permission_structure>

<examples>

Grant read access to published articles for a policy, all fields:

```json
{
	"action": "create",
	"data": [
		{
			"policy": "6a1b...uuid",
			"collection": "articles",
			"action": "read",
			"fields": ["*"],
			"permissions": { "status": { "_eq": "published" } }
		}
	]
}
```

Let a policy update only their own records:

```json
{
	"action": "create",
	"data": [
		{
			"policy": "6a1b...uuid",
			"collection": "articles",
			"action": "update",
			"fields": ["title", "body"],
			"permissions": { "user_created": { "_eq": "$CURRENT_USER" } }
		}
	]
}
```

Dynamic variables usable in filters: `$CURRENT_USER`, `$CURRENT_ROLE`, `$CURRENT_POLICIES`, `$NOW`. </examples>

<related_tools>

- `policies` — create/manage the policy a permission belongs to
- `access` — attach a policy to roles or users
- `roles` — manage roles that policies attach to
- `collections` / `fields` — the collections and fields a permission targets </related_tools>
