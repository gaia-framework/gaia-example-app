import {
  createMqttCertificateIdentity,
  createMqttCertificateProof,
  type DeviceRuntimeMqttCredential,
  type MqttCertificateIdentity,
  type MqttCertificateProof,
} from "@gaia-framework/local-agent";

export type AcceptanceMqttProvider = "generic" | "azure_event_grid";

interface EventGridCredentialResponse {
  provider: "azure_event_grid";
  brokerUrl: string;
  clientId: string;
  topicRoot: string;
  protocolVersion: 5;
  caCertificate?: string;
  authentication: {
    type: "x509_thumbprint";
    authenticationName: string;
    thumbprintSha256: string;
    expiresAt: string;
    provisionedAt: string;
  };
}

export interface AcceptanceMqttEnrollmentMaterial {
  certificateProof?: MqttCertificateProof;
  bindCredential(credential: DeviceRuntimeMqttCredential | EventGridCredentialResponse): DeviceRuntimeMqttCredential;
}

export async function prepareAcceptanceMqttEnrollment(
  provider: AcceptanceMqttProvider,
  binding: string,
): Promise<AcceptanceMqttEnrollmentMaterial> {
  if (provider !== "azure_event_grid") {
    return { bindCredential: credential => credential as DeviceRuntimeMqttCredential };
  }

  const identity = await createMqttCertificateIdentity(readCertificateValidityDays());
  return {
    certificateProof: createMqttCertificateProof("enrollment", binding, identity),
    bindCredential: credential => bindEventGridCredential(credential, identity),
  };
}

function bindEventGridCredential(
  credential: DeviceRuntimeMqttCredential | EventGridCredentialResponse,
  identity: MqttCertificateIdentity,
): DeviceRuntimeMqttCredential {
  if (credential.provider !== "azure_event_grid" || credential.authentication.type !== "x509_thumbprint") {
    throw new Error("Event Grid enrollment returned a non-certificate MQTT credential.");
  }
  if (credential.authentication.thumbprintSha256 !== identity.thumbprintSha256) {
    throw new Error("Event Grid enrollment returned a different certificate thumbprint.");
  }
  return {
    ...credential,
    authentication: {
      ...credential.authentication,
      certificatePem: identity.certificatePem,
      privateKeyPem: identity.privateKeyPem,
    },
  };
}

function readCertificateValidityDays(): number {
  const value = Number(process.env.GAIA_MQTT_CERTIFICATE_VALIDITY_DAYS ?? 90);
  if (!Number.isInteger(value) || value < 1 || value > 365) {
    throw new Error("GAIA_MQTT_CERTIFICATE_VALIDITY_DAYS must be an integer from 1 to 365.");
  }
  return value;
}
