// Runs the repo's Claude Code guard hooks inside OpenCode, so both agents refuse the same
// commands and paths. The scripts read Claude's PreToolUse JSON on stdin and exit 2 to
// block; this plugin builds that JSON from OpenCode's tool call and throws on exit 2.
// The rules live in .claude/hooks/ - change them there. See agents/herdr.md.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOKS = fileURLToPath(new URL('../../.claude/hooks/', import.meta.url));

// OpenCode tool -> [guard script, Claude-shaped tool_input built from the call's args].
const GUARDS = {
	bash: ['guard-bash.sh', (args) => ({ command: args.command })],
	edit: ['guard-paths.sh', (args) => ({ file_path: args.filePath })],
	write: ['guard-paths.sh', (args) => ({ file_path: args.filePath })],
};

export const Guards = async ({ directory }) => ({
	'tool.execute.before': async (input, output) => {
		const guard = GUARDS[input.tool];
		if (!guard) return;
		const [script, toolInput] = guard;
		const cwd = output.args.workdir ?? directory;

		const result = spawnSync(HOOKS + script, {
			cwd,
			input: JSON.stringify({ cwd, tool_input: toolInput(output.args) }),
			encoding: 'utf8',
		});

		if (result.status === 2) throw new Error(result.stderr.trim());
	},
});

// OpenCode 2.x loads only a default export of this shape; without it the plugin fails
// with "must export a default definition with an id" and the guards never run.
export default {
	id: 'opendirectus.guards',
	server: Guards,
	setup() {},
};
