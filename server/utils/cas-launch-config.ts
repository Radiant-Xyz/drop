/** Empty placeholder profiles do not give clients a command to launch. */
export function hasConfiguredLaunchProfile(
  profiles: readonly { launches: readonly { command: string }[] }[],
): boolean {
  return profiles.some((profile) =>
    profile.launches.some((launch) => launch.command.trim().length > 0),
  );
}
