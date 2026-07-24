Perform CRUD operations on Directus Access rows (policy attachments).

The **access** collection is the junction that attaches a **policy** to either a **role** or a **user**. An access row is what actually turns a policy's permissions on for people. Without an access row, a policy does nothing.

<access_control_model>

```
permissions ──▶ policies ──▶ access ──▶ roles / users
```

Each access row links one `policy` to exactly one of a `role` or a `user`. </access_control_model>

<actions>

- `create`: Attach a policy to a role or user
- `read`: Retrieve access rows (by uuid `keys`, or all)
- `update`: Modify existing attachments (each item requires its uuid `id`)
- `delete`: Remove attachments by uuid `keys` </actions>

<access_structure>

```json
{
	"policy": "6a1b...uuid", // Policy to attach (required)
	"role": "9c2d...uuid", // Attach to this role, OR...
	"user": null, // ...attach to this user. Set exactly one of role/user.
	"sort": null // Optional ordering
}
```

- Set exactly one of `role` or `user`; leave the other `null`.
- Role attachments apply the policy to every user in that role. User attachments apply it to a single user. </access_structure>

<examples>

Attach a policy to a role:

```json
{
	"action": "create",
	"data": [{ "policy": "<policy-id>", "role": "<role-id>" }]
}
```

Attach a policy directly to one user:

```json
{
	"action": "create",
	"data": [{ "policy": "<policy-id>", "user": "<user-id>" }]
}
```

Revoke by deleting the access row (find its id via `read` first). </examples>

<notes>

- Changing attachments affects how many admin/app users exist; Directus enforces user-count integrity and rejects changes that would remove the last admin or exceed license limits. </notes>

<related_tools>

- `policies` — create the policy being attached
- `permissions` — define what the policy allows
- `roles` — create the roles you attach policies to </related_tools>
