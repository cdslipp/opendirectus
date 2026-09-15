/* eslint-disable no-console */

import chalk from 'chalk';

/**
 * Checks if the current Node.js version meets the requirements for Directus.
 *
 * Validates the current Node.js major version against the minimum this package supports.
 * If it is too old, displays an error message and exits the process.
 *
 * @NOTE this is a floor, not an equality check. It previously required an exact major, which
 * rejected every Node newer than the pinned one - including the version this repo now runs on - and
 * contradicted this package's own `engines` field. The floor is kept in step with that field.
 *
 * @throws {void} Exits the process with code 1 if Node.js version is incompatible
 */
export default function checkRequirements() {
	const nodeVersion = process.versions.node;
	const currentMajor = +nodeVersion.split('.')[0];

	// Keep in sync with `engines.node` in this package's package.json
	const minimumMajor = 22;

	if (currentMajor < minimumMajor) {
		console.error(`You are running ${chalk.red(`Node.js ${nodeVersion}`)}.`);
		console.error(`Directus requires ${chalk.green(`Node.js ${minimumMajor}`)} or newer.`);
		console.error('Please adjust your Node.js version and try again.');

		process.exit(1);
	}
}
