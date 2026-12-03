import type {
  PublicPairedDevice,
  RemoteConfig,
  RemoteNotificationChannel,
} from "@kiln/protocol/web";

export interface RemoteRuntimeStatus {
  listening: boolean;
  port: number | null;
  baseUrl: string | null;
}

export interface RemoteSettingsResponse {
  ok: true;
  remote: RemoteConfig;
  runtime: RemoteRuntimeStatus;
  localPort?: number;
  activeDeviceCount: number;
}

export interface UpdateRemoteSettingsResponse {
  ok: true;
  section: "remote";
  data: RemoteConfig;
  runtime: RemoteRuntimeStatus;
  localPort?: number;
}

export interface PairAuthResponse {
  ok: true;
  device: PublicPairedDevice;
}

export interface LogoutResponse {
  ok: true;
  loggedOut: boolean;
  revokedDeviceId: string | null;
}

export interface RemoteDevicesResponse {
  ok: true;
  devices: PublicPairedDevice[];
}

export interface RevokeDeviceResponse {
  ok: true;
  revoked: boolean;
  device: PublicPairedDevice;
  closedStreams: number;
}

export interface RevokeAllDevicesResponse {
  ok: true;
  revokedCount: number;
  closedStreams: number;
}

export interface RemoteNotificationTestResponse {
  ok: true;
  delivered: true;
  channel?: RemoteNotificationChannel;
  status?: number;
}
