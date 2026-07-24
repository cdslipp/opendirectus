Perform CRUD operations on Directus Roles.

A **role** groups users and gives them a name in the org chart. Roles can be nested via `parent`. Roles themselves carry no permissions — access is granted by attaching **policies** to a role through the `access` tool.

<access_control_model>

```
permissions ──▶ policies ──▶ access ──▶ roles / users
```

To give a role abilities: create the role → create/choose a policy (`policies` tool) → attach the policy to the role (`access` tool). </access_control_model>

<actions>

- `create`: Add new roles
- `read`: Retrieve roles (by uuid `keys`, or all)
- `update`: Modify existing roles (each item requires its uuid `id`)
- `delete`: Remove roles by uuid `keys` </actions>

<role_structure>

```json
{
	"name": "Marketing", // Display name (required)
	"icon": "supervised_user_circle", // Material Symbols icon
	"description": "Marketing team members",
	"parent": null // Parent role uuid for nesting, or null for a top-level role
}
```

- `parent` enables role hierarchies. Circular nesting (a role that is its own ancestor) is rejected. </role_structure>

<examples>

Create a role, then attach a policy to it:

```json
{
	"action": "create",
	"data": [{ "name": "Marketing", "icon": "campaign" }]
}
```

Then use the `access` tool: `{ "action": "create", "data": [{ "role": "<role-id>", "policy": "<policy-id>" }] }`. </examples>

<notes>

- Deleting a role suspends its users, detaches its policies, clears its presets, and re-parents child roles. Directus enforces user-count integrity on delete.
- ALWAYS show the role URL to the user when it is present in the result. </notes>

<related_tools>

- `access` — attach policies to a role
- `policies` — create the policies to attach
- `permissions` — add rules to those policies </related_tools>
