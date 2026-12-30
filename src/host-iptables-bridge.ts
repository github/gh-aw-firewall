export function bridgeForwardRule(
  operation: '-C' | '-D',
  bridge: string,
  comment: string,
): string[] {
  return [
    '-t', 'filter', operation, 'DOCKER-USER',
    '-i', bridge, '-o', bridge,
    '-m', 'comment', '--comment', comment,
    '-j', 'ACCEPT',
  ];
}
