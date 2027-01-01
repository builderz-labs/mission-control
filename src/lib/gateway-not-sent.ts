// Only the RPC adapter can prove that the method frame was never attempted.
// A generic timeout or disconnect is not proof of non-delivery.
export class GatewayNotSentError extends Error {}
