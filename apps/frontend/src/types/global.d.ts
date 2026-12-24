export {};

declare global {
	interface Window {
		stopStreamingWithNotificationClear?: (
			prepareDispatch?: () => boolean,
		) => void;
		__ceraAppMounted?: boolean;
		/** Set while the page is about to reload itself during startup. */
		__ceraReloadPending?: boolean;
		__ceraDisplayRefreshCount?: number;
	}
}
