<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import type { LayoutData } from './$types';
	import {
		fetchLatestRelayList,
		subscribeBookmarkData,
		serRelays,
		relaysReconnectChallenge,
		resetNostr,
		summarizeRelayDiagnostics
	} from '$lib/nostr/nostrSubscriptions';
	import { kind10002, queryClient } from '$lib/utils/stores.svelte';
	import { defaultRelays } from '$lib/utils/constants';
	import { toastStore } from '$lib/utils/util';
	import { QueryClient, QueryClientProvider, type QueryClientConfig } from '@tanstack/svelte-query';
	import { t } from '@konemono/svelte5-i18n';

	let { data, children }: { data: LayoutData; children: Snippet } = $props();

	let isLoadingRelays = $state(false);
	let loadingMessage = $state('');
	let progress = $state(0);

	onMount(() => {
		let isMounted = true;

		async function init() {
			if (!data.pubkey) return;

			resetNostr();
			kind10002.set(null);

			isLoadingRelays = true;
			progress = 0;
			loadingMessage = $t('relay.loadingRelayList');

			progress = 30;
			const result = await fetchLatestRelayList(data.pubkey);

			if (!isMounted) return;

			if (result.event) {
				kind10002.set(result.event);
				// rタグが無い10002はリレーリストとして使えないのでデフォルトに戻す
				const relayTags = result.event.tags.filter((tag) => tag[0] === 'r' && tag[1]);
				serRelays(relayTags.length > 0 ? relayTags : defaultRelays);

				// 検索リレーでは見つからず、デフォルトリレーで見つかった場合は理由を出す
				if (result.source === 'default') {
					const { failed, noResponse, empty } = summarizeRelayDiagnostics(result.searchDiagnostics);
					toastStore.warning({
						title: $t('relay.searchFallback'),
						description: $t('relay.searchFallbackDetail', { failed, noResponse, empty }),
						duration: 15000
					});
				}
			} else {
				// 10002 が無くてもデフォルトリレーでブックマーク取得を試みる
				// 前のユーザーのリレー設定が残らないよう、先にデフォルトへ戻す
				serRelays(defaultRelays);
				const { failed, noResponse, empty } = summarizeRelayDiagnostics(result.searchDiagnostics);
				toastStore.error({
					title: $t('relay.notFound'),
					description: $t('relay.notFoundDetail', { failed, noResponse, empty }),
					duration: 15000
				});
			}

			progress = 70;
			loadingMessage = $t('relay.loadingBookmarkData');
			subscribeBookmarkData(data.pubkey);

			progress = 100;
			isLoadingRelays = false;
			loadingMessage = '';
		}

		init();

		return () => {
			isMounted = false;
		};
	});

	const config: QueryClientConfig = {
		defaultOptions: {
			queries: {
				staleTime: 1 * 60 * 60 * 1000,
				refetchInterval: Infinity,
				gcTime: 1 * 60 * 60 * 1000
			}
		}
	};

	queryClient.set(new QueryClient(config));

	let SvelteQueryDevtools: any = $state();

	if (import.meta.env.MODE === 'development') {
		import('@tanstack/svelte-query-devtools').then((module) => {
			SvelteQueryDevtools = module.SvelteQueryDevtools;
		});
	}

	function onVisibilityChange() {
		if (document?.visibilityState === 'visible') {
			relaysReconnectChallenge();
		}
	}
</script>

<svelte:document on:visibilitychange={onVisibilityChange} />
<QueryClientProvider client={queryClient.get()}>
	{@render children?.()}
	{#if SvelteQueryDevtools}
		<SvelteQueryDevtools initialIsOpen={false} />
	{/if}
</QueryClientProvider>

{#if isLoadingRelays}
	<div
		class="fixed bottom-20 left-1/2 flex -translate-1/2 flex-col items-center justify-center gap-4"
	>
		<!-- 回転する円 -->
		<div class="relative h-16 w-16">
			<svg class="h-16 w-16 animate-spin" viewBox="0 0 36 36" fill="none" stroke="none">
				<!-- 薄い背景円 -->
				<circle
					cx="18"
					cy="18"
					r="16"
					stroke="var(--color-secondary-300, #cbd5e1)"
					stroke-width="4"
					fill="none"
				/>
				<!-- 回転弧 -->
				<circle
					cx="18"
					cy="18"
					r="16"
					stroke="var(--color-primary-500, #6366f1)"
					stroke-width="4"
					stroke-dasharray="60 100"
					stroke-linecap="round"
					class="origin-center"
				/>
			</svg>
		</div>

		<!-- ローディングメッセージ -->
		<span class="text-primary-content dark:text-primary-content text-center text-sm font-medium">
			{loadingMessage}
		</span>
	</div>
{/if}
