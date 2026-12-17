export const AUTOMATIC_RECOVERIES = [
	"data_session_reconnect",
	"ready_redial",
	"first_activation",
] as const;
export type AutomaticRecovery = (typeof AUTOMATIC_RECOVERIES)[number];

export const RECOVERY_TRAFFIC_VETOES = [
	"carrying_stream_traffic",
	"stream_traffic_unknown",
] as const;
export type RecoveryTrafficVeto = (typeof RECOVERY_TRAFFIC_VETOES)[number];
