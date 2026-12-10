import { EXTERNAL_BRIDGE_NAME } from '../config/network-policy';
import { assignImageSource } from '../image-tag';
import { ImageBuildConfig } from './squid-service';
import { buildContainerSecurityHardening } from './service-security';

interface CliProxyEgressRelayServiceParams {
  difcProxyHost: string;
  difcProxyPort: string;
  imageConfig: ImageBuildConfig;
}

/**
 * Builds the credential-free fixed-target relay used when the DIFC proxy is
 * external to the isolated AWF network.
 */
export function buildCliProxyEgressRelayService(
  params: CliProxyEgressRelayServiceParams,
): any {
  const { difcProxyHost, difcProxyPort, imageConfig } = params;
  const { useGHCR, registry, parsedTag, projectRoot, resolveImage } = imageConfig;

  const relayService: any = {
    container_name: 'awf-cli-proxy-egress',
    networks: {
      'awf-net': {},
      [EXTERNAL_BRIDGE_NAME]: {},
    },
    extra_hosts: { 'host.docker.internal': 'host-gateway' },
    environment: {
      AWF_CLI_PROXY_RELAY_ONLY: '1',
      AWF_DIFC_PROXY_HOST: difcProxyHost,
      AWF_DIFC_PROXY_PORT: difcProxyPort,
    },
    healthcheck: {
      test: [
        'CMD',
        'node',
        '-e',
        `const s=require('net').connect(${difcProxyPort},'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))`,
      ],
      interval: '5s',
      timeout: '3s',
      retries: 5,
      start_period: '5s',
    },
    read_only: true,
    ...buildContainerSecurityHardening({ memLimit: '64m', pidsLimit: 20, cpuShares: 128 }),
    stop_grace_period: '2s',
  };
  assignImageSource(relayService, {
    useGHCR, registry, imageName: 'cli-proxy', parsedTag, projectRoot, containerDir: 'cli-proxy',
  });
  if (useGHCR && resolveImage) relayService.image = resolveImage('cli-proxy');

  return relayService;
}
