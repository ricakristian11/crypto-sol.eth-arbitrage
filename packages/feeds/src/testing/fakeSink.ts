import type { FeedStatus, NetworkFeeState, VenueQuote } from '@arb/core';
import type { FeedSink } from '../types.js';

export interface RecordingSink extends FeedSink {
  quotes: VenueQuote[];
  statuses: FeedStatus[];
  fees: NetworkFeeState[];
  /** Latest quote per venue. */
  latest(venue: string): VenueQuote | undefined;
  lastStatus(): FeedStatus | undefined;
}

export function createRecordingSink(): RecordingSink {
  const quotes: VenueQuote[] = [];
  const statuses: FeedStatus[] = [];
  const fees: NetworkFeeState[] = [];
  return {
    quotes,
    statuses,
    fees,
    onQuote: (q) => {
      quotes.push(q);
    },
    onStatus: (s) => {
      statuses.push(s);
    },
    onNetworkFee: (f) => {
      fees.push(f);
    },
    latest: (venue) => [...quotes].reverse().find((q) => q.venue === venue),
    lastStatus: () => statuses[statuses.length - 1],
  };
}
