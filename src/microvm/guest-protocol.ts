/**
 * AWF framed guest-supervisor protocol. Transport-independent: the same
 * length-prefixed JSON framing is used regardless of which VMM backend
 * carries the bytes over vsock/UDS.
 */
export * from './guest-protocol-types';
export * from './guest-protocol-codec';
export * from './guest-protocol-validation';
