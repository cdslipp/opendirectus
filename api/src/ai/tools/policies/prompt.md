Perform CRUD operations on Directus Policies.

A **policy** is a reusable bundle of permissions plus access flags (app access, admin access, TFA enforcement, IP allow-list). Policies are attached to roles or users through the `access` tool. Permissions are attached to policies through the `permissions` tool.

<access_control_model>

```
permissions ──▶ policies ──▶ access ──▶ roles / users
```

Typical flow: create a policy → add permissions to it (`permissions` tool) → attach it to a role or user (`access` tool). </access_control_model>

<actions>

- `create`: Add new policies
- `read`: Retrieve policies (by uuid `keys`, or all)
- `update`: Modify existing policies (each item requires its uuid `id`)
- `delete`: Remove policies by uuid `keys` </actions>

<policy_structure>

```json
{
	"name": "Editor", // Display name (required)
	"icon": "badge", // Material Symbols icon
	"description": "Can manage content",
	"app_access": true, // Can log in to the Data Studio app
	"admin_access": false, // Full admin bypass — grant with extreme care
	"enforce_tfa": false, // Require two-factor auth
	"ip_access": null // Array of allowed IPs/CIDR ranges, or null for any
}
```

- `admin_access: true` bypasses ALL permission checks. Only set it when the user explicitly asks for an admin policy.
- `app_access: true` is required for a user to sign in to the Directus app.
- `ip_access` must be concrete IPs or CIDR blocks (no wildcards); use `null` for unrestricted. </policy_structure>

<examples>

Create an editor policy:

```json
{
	"action": "create",
	"data": [{ "name": "Editor", "icon": "edit", "app_access": true, "admin_access": false }]
}
```

After creating, show the returned policy URL to the user, then use the `permissions` tool to add rules and the `access` tool to attach it. </examples>

<notes>

- Deleting a policy removes its attachments and permissions and can change how many admin/app users exist — Directus enforces user-count integrity and will reject deletes that would leave no admins.
- ALWAYS show the policy URL to the user when it is present in the result. </notes>

<related_tools>

- `permissions` — add collection/field rules to a policy
- `access` — attach a policy to roles or users
- `roles` — manage roles </related_tools>
