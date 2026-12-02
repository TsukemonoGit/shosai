import {
	createRxNostr,
	createRxBackwardReq,
	createRxForwardReq,
	uniq,
	type AcceptableDefaultRelaysConfig,
	type ConnectionState,
	type EventPacket,
	type OkPacket,
	createUniq
} from 'rx-nostr';
import {
	Subject,
	Subscription,
	takeUntil,
	tap,
	type Observable,
	type OperatorFunction
} from 'rxjs';
import { verifier } from '@rx-nostr/crypto';
import * as Nostr from 'nostr-typedef';
import { createTie } from './operators';
import { bookmarkableTagsSet, defaultRelays, relaySearchRelays } from '$lib/utils/constants';
import { bookmarkItemsMap, type BookmarkItem } from '$lib/types/bookmark.svelte';
import { SvelteMap } from 'svelte/reactivity';
import { relayStateMap } from '$lib/utils/stores.svelte';
import { createQuery, type QueryKey, type CreateQueryResult } from '@tanstack/svelte-query';
import { writable, type Writable } from 'svelte/store';

const rxNostr: ReturnType<typeof createRxNostr> = createRxNostr({
	verifier,
	eoseTimeout: 5000,
	okTimeout: 3000,
	authenticator: 'auto' //https://penpenpng.github.io/rx-nostr/ja/v3/auth.html
});
rxNostr.setDefaultRelays(defaultRelays);
rxNostr.createConnectionStateObservable().subscribe((packet) => {
	relayStateMap.update((value) => {
		return value.set(packet.from, packet.state);
	});
});

const [tie, tieMap] = createTie();

export function resetNostr() {
	bookmarkItemsMap.set(new SvelteMap<string, BookmarkItem>());
}

export function getRelaysById(id: string): string[] {
	return Array.from(tieMap.get(id) || []);
}

export function serRelays(relays: AcceptableDefaultRelaysConfig) {
	rxNostr.setDefaultRelays(relays);
}

// リレーごとの kind:10002 取得状況
export type RelayProbeDiagnostic = {
	url: string;
	connection: ConnectionState;
	reachedEose: boolean;
	receivedEvent: boolean;
	error?: string;
};

export type RelayListFetchResult = {
	event: Nostr.Event | null;
	// search: 検索リレーで見つかった / default: デフォルトリレーで見つかった / none: 見つからなかった
	source: 'search' | 'default' | 'none';
	searchDiagnostics: RelayProbeDiagnostic[];
	defaultDiagnostics: RelayProbeDiagnostic[];
};

// rx-nostr 内部の URL 正規化（末尾スラッシュ除去など）に合わせる
function normalizeRelayUrl(url: string): string {
	try {
		const parsed = new URL(url.trim());
		parsed.hash = '';
		try {
			parsed.pathname = decodeURI(parsed.pathname);
		} catch {
			// decode できない場合はそのまま
		}
		parsed.pathname = parsed.pathname.replace(/\/$/, '');
		parsed.hostname = parsed.hostname.replace(/\.$/, '');
		parsed.searchParams.sort();
		try {
			parsed.search = decodeURIComponent(parsed.search);
		} catch {
			// decode できない場合はそのまま
		}
		let normalized = parsed.toString();
		if (!parsed.search) normalized = normalized.replace(/\/$/, '');
		return normalized;
	} catch {
		return url.trim();
	}
}

function isTerminalConnectionState(state: ConnectionState): boolean {
	return state === 'error' || state === 'rejected' || state === 'terminated';
}

function relayDiagnosticLabel(diagnostic: RelayProbeDiagnostic): string {
	if (diagnostic.receivedEvent) return 'event received';
	if (diagnostic.reachedEose) return 'no data (EOSE)';
	if (isTerminalConnectionState(diagnostic.connection)) {
		return `connection failed (${diagnostic.connection})`;
	}
	if (diagnostic.connection === 'connected') return 'no response (timeout)';
	return `unreachable (${diagnostic.connection})`;
}

export function summarizeRelayDiagnostics(diagnostics: RelayProbeDiagnostic[]): {
	failed: number;
	noResponse: number;
	empty: number;
} {
	let failed = 0;
	let noResponse = 0;
	let empty = 0;
	for (const diagnostic of diagnostics) {
		if (diagnostic.receivedEvent) continue;
		if (isTerminalConnectionState(diagnostic.connection)) {
			failed++;
		} else if (diagnostic.reachedEose) {
			empty++;
		} else {
			noResponse++;
		}
	}
	return { failed, noResponse, empty };
}

function logRelayDiagnostics(phase: string, diagnostics: RelayProbeDiagnostic[]) {
	if (diagnostics.length === 0) return;
	console.groupCollapsed(`[kind:10002] ${phase} relays (${diagnostics.length})`);
	console.table(
		diagnostics.map((diagnostic) => ({
			relay: diagnostic.url,
			status: relayDiagnosticLabel(diagnostic),
			connection: diagnostic.connection,
			eose: diagnostic.reachedEose,
			event: diagnostic.receivedEvent,
			error: diagnostic.error ?? ''
		}))
	);
	console.groupEnd();
}

// 指定したリレー群から最新の kind:10002 を取得し、リレーごとの状態も返す
function probeRelayList(
	pubkey: string,
	relays: string[],
	timeoutMs: number
): Promise<{ event: Nostr.Event | null; diagnostics: RelayProbeDiagnostic[] }> {
	if (relays.length === 0) {
		return Promise.resolve({ event: null, diagnostics: [] });
	}

	return new Promise((resolve) => {
		const diagnostics = new Map<string, RelayProbeDiagnostic>(
			relays.map((url) => [
				normalizeRelayUrl(url),
				{
					url,
					connection: 'initialized',
					reachedEose: false,
					receivedEvent: false
				}
			])
		);
		let latestEvent: Nostr.Event | null = null;
		let settled = false;
		let targetSubId: string | undefined;

		const req = createRxBackwardReq();

		// この REQ の subId を控えて、他の購読の EOSE を拾わないようにする
		const outgoingSub = rxNostr.createOutgoingMessageObservable().subscribe(({ to, message }) => {
			if (targetSubId || !diagnostics.has(normalizeRelayUrl(to))) return;
			if (Array.isArray(message) && message[0] === 'REQ' && typeof message[1] === 'string') {
				targetSubId = message[1];
			}
		});

		const connectionSub = rxNostr.createConnectionStateObservable().subscribe(({ from, state }) => {
			const diagnostic = diagnostics.get(from);
			if (!diagnostic) return;
			diagnostic.connection = state;
			maybeFinish();
		});

		const messageSub = rxNostr.createAllMessageObservable().subscribe((packet) => {
			const diagnostic = diagnostics.get(packet.from);
			if (!diagnostic) return;
			if (targetSubId && 'subId' in packet && packet.subId !== targetSubId) return;
			if (packet.type === 'EOSE') {
				// EOSE まで来てイベントが無ければ「リレーは生きているがデータが無い」
				diagnostic.reachedEose = true;
				maybeFinish();
			}
		});

		const errorSub = rxNostr.createAllErrorObservable().subscribe(({ from, reason }) => {
			const diagnostic = diagnostics.get(from);
			if (!diagnostic) return;
			diagnostic.error = reason instanceof Error ? reason.message : String(reason);
		});

		const sub = rxNostr
			.use(req, { relays })
			.pipe(
				tie,
				// uniq() は同じイベントを2件目以降のリレーから落とすため、
				// リレーごとの受信記録は uniq() より前で更新する
				tap((packet) => {
					if (targetSubId && packet.subId !== targetSubId) return;
					const diagnostic = diagnostics.get(normalizeRelayUrl(packet.from));
					if (diagnostic) diagnostic.receivedEvent = true;
				}),
				uniq()
			)
			.subscribe({
				next: (packet) => {
					const evt = packet.event;
					if (!evt) return;
					if (!latestEvent || evt.created_at > latestEvent.created_at) latestEvent = evt;
				},
				error: () => finish(),
				complete: () => finish()
			});

		const timer = setTimeout(() => finish(), timeoutMs);

		function finish() {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			outgoingSub.unsubscribe();
			connectionSub.unsubscribe();
			messageSub.unsubscribe();
			errorSub.unsubscribe();
			sub.unsubscribe();
			req.over();
			// 最終的な接続状態を取り直す
			for (const [normalizedUrl, diagnostic] of diagnostics) {
				const status = rxNostr.getRelayStatus(normalizedUrl);
				if (status) diagnostic.connection = status.connection;
			}
			resolve({ event: latestEvent, diagnostics: [...diagnostics.values()] });
		}

		function maybeFinish() {
			if (settled) return;
			// 全リレーが EOSE か接続失敗になったら待たずに終了する
			const allFinished = [...diagnostics.values()].every(
				(diagnostic) => diagnostic.reachedEose || isTerminalConnectionState(diagnostic.connection)
			);
			if (allFinished) finish();
		}

		req.emit([
			{
				kinds: [10002],
				authors: [pubkey],
				limit: 1
			}
		]);
	});
}

// 最新の kind:10002 を取得する。まず検索リレー、ダメならデフォルトリレーにフォールバックする。
export async function fetchLatestRelayList(
	pubkey: string,
	options: {
		searchRelays?: string[];
		fallbackRelays?: string[];
		timeoutMs?: number;
	} = {}
): Promise<RelayListFetchResult> {
	const {
		searchRelays = relaySearchRelays,
		fallbackRelays = Object.keys(rxNostr.getDefaultRelays()),
		timeoutMs = 5000
	} = options;

	const search = await probeRelayList(pubkey, searchRelays, timeoutMs);
	logRelayDiagnostics('search', search.diagnostics);
	if (search.event) {
		return {
			event: search.event,
			source: 'search',
			searchDiagnostics: search.diagnostics,
			defaultDiagnostics: []
		};
	}

	const fallback = fallbackRelays.length
		? await probeRelayList(pubkey, fallbackRelays, timeoutMs)
		: { event: null, diagnostics: [] as RelayProbeDiagnostic[] };
	logRelayDiagnostics('default', fallback.diagnostics);

	return {
		event: fallback.event,
		source: fallback.event ? 'default' : 'none',
		searchDiagnostics: search.diagnostics,
		defaultDiagnostics: fallback.diagnostics
	};
}
function generateAtag(event: Nostr.Event): string {
	const dTag = event.tags.find((tag) => tag[0] === 'd')?.[1];
	return `${event.kind}:${event.pubkey}:${dTag || ''}`;
}
// タグから値を取得するヘルパー関数
function getTagValue(event: Nostr.Event, tagName: string): string | undefined {
	return event.tags.find((tag) => tag[0] === tagName)?.[1];
}

// イベントをBookmarkItemに変換
function eventToBookmarkItem(event: Nostr.Event): BookmarkItem {
	return {
		atag: generateAtag(event),
		identifier: getTagValue(event, 'd'),
		title: getTagValue(event, 'title') || getTagValue(event, 'name') || '',
		image: getTagValue(event, 'image') || getTagValue(event, 'picture'),
		description: getTagValue(event, 'description') || '',
		event
	};
}

export function isBookmarkEvent(evt: Nostr.Event): boolean {
	return evt.tags.some(([tagName]) => bookmarkableTagsSet.has(tagName));
}

function upsertByAtag(incoming: Nostr.Event) {
	const bookmarkItem = eventToBookmarkItem(incoming);
	//bookmarkItemsMapを直接操作
	bookmarkItemsMap.update((current) => {
		const existing = current.get(bookmarkItem.atag);
		if (!existing || incoming.created_at > existing.event.created_at) {
			const newMap = new SvelteMap(current);
			newMap.set(bookmarkItem.atag, bookmarkItem);
			return newMap;
		}
		return current;
	});
}

// kind: 10003 の初期イベントを生成するヘルパー関数
//10003イベントもってない人も10003操作できるように
function createInitialKind10003Event(pubkey: string): Nostr.Event {
	return {
		kind: 10003,
		pubkey: pubkey,
		tags: [],
		content: '',
		id: '',
		sig: '',
		created_at: 0
	};
}
let subscription: Subscription;
// bookmarks購読（relay listが確定してから呼ばれる）
export function subscribeBookmarkData(pubkey: string) {
	if (!rxNostr) return;
	const initialEvent = createInitialKind10003Event(pubkey);

	const initialBookmarkItem = eventToBookmarkItem(initialEvent);

	// writableストアのsetメソッドで初期化
	const initialMap = new SvelteMap<string, BookmarkItem>();
	initialMap.set(initialBookmarkItem.atag, initialBookmarkItem);

	bookmarkItemsMap.set(initialMap);

	const req = createRxForwardReq();
	//購読中のものがあったら終わらせる（トップページに戻って別ユーザーで開きなおしたときに前のユーザーのブクマが取得されていたので）
	if (subscription) {
		subscription.unsubscribe();
	}

	subscription = rxNostr
		.use(req)
		.pipe(tie, uniq())
		.subscribe({
			next: (packet) => {
				const evt = packet.event;
				if (!evt) return;
				//	console.log(evt);
				switch (evt.kind) {
					case 10003:
						upsertByAtag(evt);
						break;
					case 30001:
						if (isBookmarkEvent(evt)) {
							upsertByAtag(evt);
						}
						break;
					case 30003:
						upsertByAtag(evt);
						break;
				}
			},
			error: (err) => console.error('bookmark subscription error:', err)
		});

	req.emit([
		{ kinds: [10003], authors: [pubkey], limit: 1 },
		{ kinds: [30001], authors: [pubkey] },
		{ kinds: [30003], authors: [pubkey] }
	]);
}
export type ReqStatus = 'loading' | 'success' | 'error' | 'nodata';

export function useReq(
	queryKey: QueryKey,
	filters: Nostr.Filter[],
	operator?: OperatorFunction<EventPacket, EventPacket> | undefined,
	relays?: string[]
): CreateQueryResult<EventPacket | null, Error> {
	const result = createQuery<EventPacket | null, Error>({
		queryKey,
		queryFn: ({ signal }) => {
			//りフェッチクエリーしたときにuniqueリセットされてほしいからここに書く
			const keyFn = (packet: EventPacket): string => packet.event.id;
			const [unique] = createUniq(keyFn);

			const req = createRxBackwardReq();
			const obs = rxNostr.use(req, { relays }).pipe(tie, unique, operator ? operator : tap());

			return new Promise<EventPacket | null>((resolve, reject) => {
				const unsubscribe$ = new Subject<void>();
				let hasData = false;

				signal.addEventListener('abort', () => {
					unsubscribe$.next();
					unsubscribe$.complete();
				});

				obs.pipe(takeUntil(unsubscribe$)).subscribe({
					next: (data) => {
						hasData = true;
						// TanStack Queryのキャッシュを直接更新する
						// resolveは最初のデータ取得時のみ
						resolve(data);

						// queryClient.setQueryData(queryKey, data);
					},
					error: (e) => {
						reject(e);
						unsubscribe$.next();
						unsubscribe$.complete();
					},
					complete: () => {
						// ストリームが完了したら、データがなければnullで解決
						if (!hasData) {
							resolve(null);
						}
						unsubscribe$.next();
						unsubscribe$.complete();
					}
				});

				req.emit(filters);
				req.over();
			});
		},
		staleTime: Infinity,
		gcTime: Infinity
	});

	return result;
}

const maxWaitingTime = 5000; // 3秒

/**
 * 署名済みNostrイベントをリレーに送信します。
 * @param ev 署名済みのNostrイベントオブジェクト
 * @returns リレーからのOKパケットの配列を返します。
 */
export async function publishSignEvent(ev: Nostr.Event): Promise<OkPacket[]> {
	return new Promise<OkPacket[]>((resolve) => {
		const results: OkPacket[] = [];
		// eslint-disable-next-line prefer-const
		let subscription: Subscription | null;

		// タイムアウトを設定
		const timeoutId = setTimeout(() => {
			console.warn(`Event ${ev.id.slice(0, 8)} publish timed out.`);
			if (subscription) {
				subscription.unsubscribe();
			}
			resolve(results); // タイムアウト時の時点で収集したOKパケットを返す
		}, maxWaitingTime);

		subscription = rxNostr.send(ev).subscribe({
			next: (packet) => {
				// OKパケットのみを収集
				if (packet.ok) {
					results.push(packet);
				}
			},
			complete: () => {
				// Observableが完了したら、タイマーをクリアして解決
				clearTimeout(timeoutId);
				resolve(results);
			},
			error: (err) => {
				// エラーが発生したら、タイマーをクリアして空の配列で解決
				console.error('イベント送信中にエラーが発生しました:', err);
				clearTimeout(timeoutId);
				resolve([]);
			}
		});
	});
}

export async function relaysReconnectChallenge() {
	const defoRelays = rxNostr.getDefaultRelays();
	await Promise.all(
		Object.keys(defoRelays)
			.filter((key) => defoRelays[key].read && rxNostr.getRelayStatus(key)?.connection === 'error')
			.map((key) => {
				console.log(`Reconnecting relay: ${key}`);
				return rxNostr.reconnect(key);
			})
	);
}

export type RelayEventStatus = {
	url: string;
	status: 'waiting' | 'receiving' | 'completed' | 'timeout';
	eventIds: Set<string>;
};

export type RelayTrackingOptions = {
	timeout?: number;
};
// 新しい全体ステータスの型を定義
export type OverallStatus = 'fetching' | 'completed' | 'timeout';

export function useRelayEventTracking(
	filters: Nostr.Filter[],
	operator?: OperatorFunction<EventPacket, EventPacket> | null,
	relays?: string[],
	options: RelayTrackingOptions = {}
): {
	relayEventStatus: Writable<Record<string, RelayEventStatus>>;
	overallStatus: Writable<OverallStatus>; // 追加
	event: Writable<Nostr.Event | null>;
	cleanup: () => void;
} {
	const { timeout = 15000 } = options;

	if (Object.entries(rxNostr.getDefaultRelays()).length <= 0) {
		throw new Error('No default relays configured');
	}

	const targetRelays = relays || Object.keys(rxNostr.getDefaultRelays());

	// 全体のイベント取得状況
	const overallStatus = writable<OverallStatus>('fetching'); // 追加

	// リレーごとのイベント取得状況
	const relayEventStatus = writable<Record<string, RelayEventStatus>>(
		Object.fromEntries(
			targetRelays.map((url) => [
				url,
				{
					url,
					status: 'waiting' as const,
					event: null,
					eventIds: new Set<string>()
				}
			])
		)
	);

	// 見つかった最新のイベント
	const eventStore = writable<Nostr.Event | null>(null);

	let isCompleted = false;
	let timeoutHandle: number;

	const req = createRxBackwardReq();

	const obs: Observable<EventPacket> = rxNostr
		.use(req, {
			relays: targetRelays
		})
		.pipe(tie, operator ? operator : tap());

	// タイムアウト設定
	// eslint-disable-next-line prefer-const
	timeoutHandle = setTimeout(() => {
		if (!isCompleted) {
			isCompleted = true;
			console.log('Request timeout');
			req.over();

			// 全体ステータスをtimeoutに更新
			overallStatus.set('timeout'); // 追加

			// まだイベントを受信していないリレーをtimeout状態に
			relayEventStatus.update((statuses) => {
				const updated = { ...statuses };
				Object.keys(updated).forEach((relayUrl) => {
					if (updated[relayUrl].status === 'waiting') {
						updated[relayUrl].status = 'timeout';
					} else if (updated[relayUrl].status === 'receiving') {
						updated[relayUrl].status = 'completed';
					}
				});
				return updated;
			});
		}
	}, timeout);

	const sub = obs.subscribe({
		next: (packet: EventPacket) => {
			if (isCompleted) return;

			// ... (既存のイベント更新ロジック)
			eventStore.update((currentEvent) => {
				if (!currentEvent || packet.event.created_at > currentEvent.created_at) {
					return packet.event;
				}
				return currentEvent;
			});

			const fromRelay = packet.from;
			relayEventStatus.update((statuses) => {
				const updated = { ...statuses };
				if (!updated[fromRelay]) {
					updated[fromRelay] = {
						url: fromRelay,
						status: 'receiving',
						eventIds: new Set()
					};
				}
				updated[fromRelay].status = 'receiving';
				updated[fromRelay].eventIds.add(packet.event.id);
				return updated;
			});
		},
		complete: () => {
			if (!isCompleted) {
				isCompleted = true;
				clearTimeout(timeoutHandle);
				console.log('Request completed');

				// 全体ステータスをcompletedに更新
				overallStatus.set('completed'); // 追加

				// 全リレーの状態を最終化
				relayEventStatus.update((statuses) => {
					const updated = { ...statuses };
					Object.keys(updated).forEach((relayUrl) => {
						if (updated[relayUrl].status === 'waiting') {
							updated[relayUrl].status = 'timeout';
						} else if (updated[relayUrl].status === 'receiving') {
							updated[relayUrl].status = 'completed';
						}
					});
					return updated;
				});
			}
		},
		error: (e) => {
			console.log('Request error:', e);
			if (!isCompleted) {
				isCompleted = true;
				clearTimeout(timeoutHandle);
				req.over();

				// エラー時も全体ステータスをcompletedとして扱うか、専用の'error'状態を追加する
				overallStatus.set('completed'); // または 'error' を追加
			}
		}
	});

	req.emit(filters);

	const cleanup = () => {
		if (timeoutHandle) {
			clearTimeout(timeoutHandle);
		}
		sub.unsubscribe();
		req.over();
	};

	return {
		relayEventStatus,
		overallStatus, // 追加
		event: eventStore,
		cleanup
	};
}
