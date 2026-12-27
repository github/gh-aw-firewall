import { createAllowedEndpoints } from './network-plan-endpoints';

it('keeps the first endpoint for each IP and port in policy order', () => {
  expect(createAllowedEndpoints(false, [
    { ip: '172.30.0.10', ports: [3128, 8443, 8443] },
    { ip: '172.30.0.60', ports: [8443] },
  ])).toEqual([
    { name: 'squid', ip: '172.30.0.10', port: 3128 },
    { name: 'control-peer', ip: '172.30.0.10', port: 8443 },
    { name: 'control-peer', ip: '172.30.0.60', port: 8443 },
  ]);
});
