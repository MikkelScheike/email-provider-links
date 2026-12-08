/**
 * Concurrent DNS Detection Engine
 * 
 * Implements parallel MX/TXT record lookups for 2x faster business domain detection.
 * Uses Promise.allSettled for fault tolerance and intelligent result merging.
 */

import { promisify } from 'util';
import { resolveMx, resolveTxt } from 'dns';
import { isIP } from 'net';
import { EmailProvider } from './api';
import { DnsConstants, isTestEnvironment } from './constants';

// Convert Node.js callback-style DNS functions to Promise-based
const resolveMxAsync = promisify(resolveMx);
const resolveTxtAsync = promisify(resolveTxt);

type MXRecordLike = { exchange?: string };
type TXTRecordLike = string;

const PRIVATE_DNS_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.localdomain',
  '.home',
  '.lan',
  '.corp',
  '.arpa'
];

/**
 * Hostnames that are safe to send to a recursive resolver.
 * Rejects addresses, single-label names, and private-use suffixes.
 */
export function isPublicDnsName(hostname: string): boolean {
  const host = hostname.toLowerCase().trim().replace(/\.+$/, '');
  if (!host || host.includes('..') || isIP(host) !== 0) {
    return false;
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) {
    return false;
  }
  return !PRIVATE_DNS_SUFFIXES.some(suffix => host.endsWith(suffix));
}

/**
 * True when hostname equals pattern or is a DNS subdomain of pattern.
 * Avoids substring false positives (e.g. "notgoogle.com" vs "google.com").
 */
export function hostnameMatchesPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  const pat = pattern.toLowerCase().replace(/\.+$/, '');
  if (!host || !pat) return false;
  return host === pat || host.endsWith('.' + pat);
}

/** All DNS labels of a hostname from most-specific to TLD (for MX suffix lookup). */
function hostnameSuffixes(hostname: string): string[] {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return [];
  const parts = host.split('.');
  const suffixes: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    suffixes.push(parts.slice(i).join('.'));
  }
  return suffixes;
}

function addToMxIndex(index: Map<string, EmailProvider[]>, pattern: string, provider: EmailProvider): void {
  const key = pattern.toLowerCase().replace(/\.+$/, '');
  if (!key) return;
  const list = index.get(key);
  if (list) {
    list.push(provider);
  } else {
    index.set(key, [provider]);
  }
}

/**
 * Process-wide sliding-window rate limiter for DNS lookups.
 */
class DnsRateLimiter {
  private timestamps: number[] = [];
  private maxPerMinute: number;

  constructor(maxPerMinute: number = DnsConstants.MAX_REQUESTS_PER_MINUTE) {
    this.maxPerMinute = maxPerMinute;
  }

  setLimit(maxPerMinute: number): void {
    this.maxPerMinute = maxPerMinute;
  }

  reset(): void {
    this.timestamps = [];
  }

  /**
   * Records a DNS detection attempt. Throws if the limit is exceeded.
   * Skipped in test environments unless FORCE_DNS_RATE_LIMIT=1.
   */
  acquire(): void {
    const forceInTests = process.env.FORCE_DNS_RATE_LIMIT === '1';
    if (!forceInTests && isTestEnvironment()) {
      return;
    }

    const now = Date.now();
    const windowMs = 60_000;
    this.timestamps = this.timestamps.filter(t => now - t < windowMs);

    if (this.timestamps.length >= this.maxPerMinute) {
      const oldest = this.timestamps[0] ?? now;
      const retryAfterMs = windowMs - (now - oldest);
      const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      throw new Error(`Rate limit exceeded. Try again in ${retryAfterSec} seconds`);
    }

    this.timestamps.push(now);
  }
}

const dnsRateLimiter = new DnsRateLimiter();

/** Reset rate limiter state (for tests). */
export function resetDnsRateLimiter(): void {
  dnsRateLimiter.reset();
  dnsResultCacheMax = DNS_RESULT_CACHE_MAX_DEFAULT;
  clearDnsResultCache();
}

/** Override the per-minute limit (for tests / advanced config). */
export function setDnsRateLimit(maxPerMinute: number): void {
  dnsRateLimiter.setLimit(maxPerMinute);
}

/**
 * Configuration for concurrent DNS detection
 */
export interface ConcurrentDNSConfig {
  /** Timeout for DNS queries in milliseconds */
  timeout: number;
  /** Enable parallel DNS queries (vs sequential fallback) */
  enableParallel: boolean;
  /** Prioritize MX record matches over TXT */
  prioritizeMX: boolean;
  /** Collect detailed debugging information */
  collectDebugInfo: boolean;
  /** Fall back to sequential mode on parallel failure */
  fallbackToSequential: boolean;
}

/**
 * Result from a single DNS query (MX or TXT)
 */
export interface DNSQueryResult {
  /** Type of DNS record queried */
  type: 'mx' | 'txt';
  /** Whether the query succeeded */
  success: boolean;
  /** DNS records returned (if successful) */
  records?: MXRecordLike[] | TXTRecordLike[];
  /** Error information (if failed) */
  error?: Error;
  /** Query execution time in milliseconds */
  timing: number;
  /** Raw DNS response for debugging */
  rawResponse?: unknown;
}

/**
 * Result from concurrent DNS detection
 */
export interface ConcurrentDNSResult {
  /** Detected email provider (null if none found) */
  provider: EmailProvider | null;
  /** Method used for detection */
  detectionMethod: 'mx_record' | 'txt_record' | 'both' | 'proxy_detected' | null;
  /** Confidence score (0-1, higher = more confident) */
  confidence: number;
  /** Proxy service detected (if any) */
  proxyService?: string;
  /** Detailed timing information */
  timing: {
    mx: number;
    txt: number;
    total: number;
  };
  /** Debug information (if enabled) */
  debug?: {
    mxMatches: string[];
    txtMatches: string[];
    conflicts: boolean;
    queries: DNSQueryResult[];
    fallbackUsed: boolean;
  } | undefined;
}

/**
 * Provider match with confidence scoring
 */
interface ProviderMatch {
  provider: EmailProvider;
  method: 'mx_record' | 'txt_record';
  confidence: number;
  matchedPatterns: string[];
}

/**
 * Default configuration for concurrent DNS detection
 */
const DEFAULT_CONFIG: ConcurrentDNSConfig = {
  timeout: 5000,
  enableParallel: true,
  prioritizeMX: true,
  collectDebugInfo: false,
  fallbackToSequential: true
};

/**
 * Concurrent DNS Detection Engine
 */
export class ConcurrentDNSDetector {
  // Store active query states
  private activeQueries: Set<{ promise: Promise<unknown>, reject: (error: Error) => void }> = new Set();

  // Cleanup method for tests
  cleanup() {
    // Cancel any in-progress timeouts
    const timeoutError = new Error('Operation cancelled by cleanup');
    for (const { reject } of this.activeQueries) {
      reject(timeoutError);
    }
    this.activeQueries.clear();
    return Promise.resolve();
  }
  private config: ConcurrentDNSConfig;
  private providers: EmailProvider[];
  private mxIndex: Map<string, EmailProvider[]>;
  private proxyMxIndex: Map<string, EmailProvider[]>;

  constructor(providers: EmailProvider[], config: Partial<ConcurrentDNSConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.providers = providers.filter(p => 
      p.customDomainDetection && 
      (p.customDomainDetection.mxPatterns || p.customDomainDetection.txtPatterns)
    );
    this.mxIndex = new Map();
    this.proxyMxIndex = new Map();
    for (const provider of this.providers) {
      for (const pattern of provider.customDomainDetection?.mxPatterns ?? []) {
        addToMxIndex(this.mxIndex, pattern, provider);
        if (provider.type === 'proxy_service') {
          addToMxIndex(this.proxyMxIndex, pattern, provider);
        }
      }
    }
  }

  private providersForMxQuery(query: DNSQueryResult): EmailProvider[] {
    const seen = new Set<EmailProvider>();
    const candidates: EmailProvider[] = [];
    if (!query.records) return candidates;

    for (const record of query.records) {
      if (typeof record !== 'object' || record === null) continue;
      const exchange = (record as MXRecordLike).exchange || '';
      for (const suffix of hostnameSuffixes(exchange)) {
        const matches = this.mxIndex.get(suffix);
        if (!matches) continue;
        for (const provider of matches) {
          if (!seen.has(provider)) {
            seen.add(provider);
            candidates.push(provider);
          }
        }
      }
    }

    return candidates;
  }

  /**
   * Detect provider for a domain using concurrent DNS lookups
   */
  async detectProvider(domain: string): Promise<ConcurrentDNSResult> {
    const startTime = Date.now();
    const normalizedDomain = domain.toLowerCase().trim().replace(/\.+$/, '');

    // Initialize result
    const result: ConcurrentDNSResult = {
      provider: null,
      detectionMethod: null,
      confidence: 0,
      timing: { mx: 0, txt: 0, total: 0 },
      debug: this.config.collectDebugInfo ? {
        mxMatches: [],
        txtMatches: [],
        conflicts: false,
        queries: [],
        fallbackUsed: false
      } : undefined
    };

    if (!isPublicDnsName(normalizedDomain)) {
      result.timing.total = Date.now() - startTime;
      return result;
    }

    // Enforce process-wide DNS rate limit before any network I/O
    dnsRateLimiter.acquire();

    try {
      let queries: DNSQueryResult[];

      if (this.config.enableParallel) {
        queries = await this.performParallelQueries(normalizedDomain);
      } else {
        queries = await this.performSequentialQueries(normalizedDomain);
      }

      // Update timing information
      result.timing = this.calculateTiming(queries, startTime);
      
      if (this.config.collectDebugInfo && result.debug) {
        result.debug.queries = queries;
      }

      // Find provider matches
      const matches = this.findProviderMatches(queries);
      
      if (this.config.collectDebugInfo && result.debug) {
        result.debug.mxMatches = matches.filter(m => m.method === 'mx_record').map(m => m.provider.companyProvider);
        result.debug.txtMatches = matches.filter(m => m.method === 'txt_record').map(m => m.provider.companyProvider);
        result.debug.conflicts = matches.length > 1;
      }

      // Select best match
      const bestMatch = this.selectBestMatch(matches);
      
      if (bestMatch) {
        result.provider = bestMatch.provider;
        result.detectionMethod = bestMatch.method;
        result.confidence = bestMatch.confidence;
      } else {
        // Check for proxy services
        const proxyResult = this.detectProxy(queries);
        if (proxyResult) {
          result.detectionMethod = 'proxy_detected';
          result.proxyService = proxyResult;
          result.confidence = 0.9; // High confidence in proxy detection
        }
      }

    } catch (error) {
      // Handle fallback to sequential if parallel fails
      if (this.config.enableParallel && this.config.fallbackToSequential) {
        if (this.config.collectDebugInfo && result.debug) {
          result.debug.fallbackUsed = true;
        }
        
        try {
          const fallbackQueries = await this.performSequentialQueries(normalizedDomain);
          result.timing = this.calculateTiming(fallbackQueries, startTime);
          
          const matches = this.findProviderMatches(fallbackQueries);
          const bestMatch = this.selectBestMatch(matches);
          
          if (bestMatch) {
            result.provider = bestMatch.provider;
            result.detectionMethod = bestMatch.method;
            result.confidence = bestMatch.confidence * 0.9; // Slightly lower confidence for fallback
          }
        } catch {
          // Both parallel and sequential failed; stay silent for library consumers
        }
      }
    }

    result.timing.total = Date.now() - startTime;
    return result;
  }

  /**
   * Perform DNS queries in parallel using Promise.allSettled with smart optimization
   */
  private async performParallelQueries(domain: string): Promise<DNSQueryResult[]> {
    const queries = [
      this.queryMX(domain),
      this.queryTXT(domain)
    ];

    const results = await Promise.allSettled(queries);
    
    const mappedResults = results.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      } else {
        return {
          type: index === 0 ? 'mx' : 'txt',
          success: false,
          error: result.reason,
          timing: this.config.timeout
        } as DNSQueryResult;
      }
    });

    // If MX query succeeded and found a strong match, we can be confident
    // and potentially ignore TXT timing for performance reporting
    const mxResult = mappedResults[0];
    const txtResult = mappedResults[1];
    
    if (mxResult && mxResult.success && this.hasMXMatch(mxResult) && this.config.prioritizeMX) {
      // Create an optimized TXT result that indicates it wasn't needed
      const optimizedTxtResult: DNSQueryResult = {
        type: 'txt',
        success: txtResult?.success || false,
        records: txtResult?.records || [],
        timing: 0 // Don't count TXT time if MX was sufficient
      };
      
      if (txtResult?.error) {
        optimizedTxtResult.error = txtResult.error;
      }
      
      if (txtResult?.rawResponse) {
        optimizedTxtResult.rawResponse = txtResult.rawResponse;
      }
      return [mxResult, optimizedTxtResult];
    }

    return mappedResults;
  }

  /**
   * Perform DNS queries sequentially (fallback mode)
   */
  private async performSequentialQueries(domain: string): Promise<DNSQueryResult[]> {
    const results: DNSQueryResult[] = [];

    // Try MX first
    try {
      const mxResult = await this.queryMX(domain);
      results.push(mxResult);
      
      // If MX succeeds and finds a match, we might skip TXT for performance
      if (mxResult.success && this.hasMXMatch(mxResult)) {
        // Add a placeholder TXT result
        results.push({
          type: 'txt',
          success: false,
          timing: 0,
          error: new Error('Skipped due to MX match')
        });
        return results;
      }
    } catch (error) {
      results.push({
        type: 'mx',
        success: false,
        error: error as Error,
        timing: this.config.timeout
      });
    }

    // Try TXT
    try {
      const txtResult = await this.queryTXT(domain);
      results.push(txtResult);
    } catch (error) {
      results.push({
        type: 'txt',
        success: false,
        error: error as Error,
        timing: this.config.timeout
      });
    }

    return results;
  }

  /**
   * Query MX records with timeout
   */
  private async queryMX(domain: string): Promise<DNSQueryResult> {
    const startTime = Date.now();
    
    try {
      const records = await this.withTimeout(
        () => resolveMxAsync(domain) as unknown as Promise<MXRecordLike[]>,
        this.config.timeout
      );
      
      return {
        type: 'mx',
        success: true,
        records,
        timing: Date.now() - startTime,
        rawResponse: this.config.collectDebugInfo ? records : undefined
      };
    } catch (error) {
      return {
        type: 'mx',
        success: false,
        error: error as Error,
        timing: Date.now() - startTime
      };
    }
  }

  /**
   * Query TXT records with timeout
   */
  private async queryTXT(domain: string): Promise<DNSQueryResult> {
    const startTime = Date.now();
    
    try {
      const records = await this.withTimeout(
        () => resolveTxtAsync(domain) as unknown as Promise<string[][]>,
        this.config.timeout
      );
      const flatRecords = records.flat();
      
      return {
        type: 'txt',
        success: true,
        records: flatRecords,
        timing: Date.now() - startTime,
        rawResponse: this.config.collectDebugInfo ? records : undefined
      };
    } catch (error) {
      return {
        type: 'txt',
        success: false,
        error: error as Error,
        timing: Date.now() - startTime
      };
    }
  }

  /**
   * Find provider matches from DNS query results
   */
  private findProviderMatches(queries: DNSQueryResult[]): ProviderMatch[] {
    const matches: ProviderMatch[] = [];

    for (const query of queries) {
      if (!query.success || !query.records) continue;

      const candidates = query.type === 'mx' ? this.providersForMxQuery(query) : this.providers;
      for (const provider of candidates) {
        const match = this.matchProvider(provider, query);
        if (match) {
          matches.push(match);
        }
      }
    }

    return matches;
  }

  /**
   * Match a provider against DNS query results
   */
  private matchProvider(provider: EmailProvider, query: DNSQueryResult): ProviderMatch | null {
    if (!provider.customDomainDetection || !query.records) return null;

    const detection = provider.customDomainDetection;
    let matchedPatterns: string[] = [];
    let confidence = 0;

    if (query.type === 'mx' && detection.mxPatterns) {
      for (const record of query.records) {
        if (typeof record !== 'object' || record === null) continue;
        const exchange = (record as MXRecordLike).exchange?.toLowerCase() || '';
        
        for (const pattern of detection.mxPatterns) {
          if (hostnameMatchesPattern(exchange, pattern)) {
            matchedPatterns.push(pattern);
            confidence = Math.max(confidence, 0.9); // High confidence for MX matches
          }
        }
      }
    } else if (query.type === 'txt' && detection.txtPatterns) {
      for (const record of query.records) {
        if (typeof record !== 'string') continue;
        const txtRecord = record.toLowerCase();
        
        for (const pattern of detection.txtPatterns) {
          if (txtRecord.includes(pattern.toLowerCase())) {
            matchedPatterns.push(pattern);
            confidence = Math.max(confidence, 0.7); // Medium confidence for TXT matches
          }
        }
      }
    }

    if (matchedPatterns.length > 0) {
      return {
        provider,
        method: query.type === 'mx' ? 'mx_record' : 'txt_record',
        confidence: confidence * (matchedPatterns.length / (detection.mxPatterns?.length || detection.txtPatterns?.length || 1)),
        matchedPatterns
      };
    }

    return null;
  }

  /**
   * Select the best provider match from multiple candidates
   */
  private selectBestMatch(matches: ProviderMatch[]): ProviderMatch | null {
    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0] ?? null;

    // Sort by confidence and preference for MX records
    const sortedMatches = matches.sort((a, b) => {
      // Prioritize MX records if configured
      if (this.config.prioritizeMX) {
        if (a.method === 'mx_record' && b.method !== 'mx_record') return -1;
        if (b.method === 'mx_record' && a.method !== 'mx_record') return 1;
      }
      
      // Then by confidence
      return b.confidence - a.confidence;
    });
    
    return sortedMatches.length > 0 ? (sortedMatches[0] ?? null) : null;
  }

  /**
   * Check if MX result has potential matches (for sequential optimization)
   */
  private hasMXMatch(mxResult: DNSQueryResult): boolean {
    if (!mxResult.success || !mxResult.records) return false;

    for (const provider of this.providersForMxQuery(mxResult)) {
      const match = this.matchProvider(provider, mxResult);
      if (match) return true;
    }

    return false;
  }

  /**
   * Detect proxy services from DNS results
   */
  private detectProxy(queries: DNSQueryResult[]): string | null {
    const mxQuery = queries.find(q => q.type === 'mx' && q.success);
    if (!mxQuery?.records) return null;

    for (const record of mxQuery.records) {
      if (typeof record !== 'object' || record === null) continue;
      const exchange = (record as MXRecordLike).exchange?.toLowerCase() || '';
      for (const suffix of hostnameSuffixes(exchange)) {
        const matches = this.proxyMxIndex.get(suffix);
        if (!matches) continue;
        for (const provider of matches) {
          const patterns = provider.customDomainDetection?.mxPatterns;
          if (!patterns) continue;
          for (const pattern of patterns) {
            if (hostnameMatchesPattern(exchange, pattern)) {
              return provider.companyProvider;
            }
          }
        }
      }
    }

    return null;
  }

  /**
   * Calculate timing information from query results
   */
  private calculateTiming(queries: DNSQueryResult[], startTime: number): {
    mx: number;
    txt: number;
    total: number;
  } {
    const mxQuery = queries.find(q => q.type === 'mx');
    const txtQuery = queries.find(q => q.type === 'txt');

    return {
      mx: mxQuery?.timing || 0,
      txt: txtQuery?.timing || 0,
      total: Date.now() - startTime
    };
  }

  /**
   * Wrap a promise with a timeout
   */
  private withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
    // For extremely small timeouts, avoid starting the underlying DNS query at all
    if (ms <= 1) {
      return Promise.reject(new Error(`DNS query timeout after ${ms}ms`));
    }

    let rejectFn: ((error: Error) => void) | undefined;
    let queryEntry: { promise: Promise<unknown>; reject: (error: Error) => void } | undefined;

    const wrappedPromise = new Promise<T>((resolve, reject) => {
      rejectFn = reject;
      const timeout = setTimeout(() => reject(new Error(`DNS query timeout after ${ms}ms`)), ms);
      (timeout as unknown as { unref?: () => void }).unref?.();

      // Start the underlying operation only after setting up the timeout
      fn()
        .then(resolve)
        .catch(reject)
        .finally(() => {
          clearTimeout(timeout);
          // Clean up active query
          if (queryEntry) {
            this.activeQueries.delete(queryEntry);
          }
        });
    });

    // Track active query for potential cleanup in tests
    if (rejectFn) {
      queryEntry = { promise: wrappedPromise, reject: rejectFn };
      this.activeQueries.add(queryEntry);
    }
    return wrappedPromise;
  }
}

/**
 * Factory function to create a concurrent DNS detector
 */
export function createConcurrentDNSDetector(
  providers: EmailProvider[], 
  config?: Partial<ConcurrentDNSConfig>
): ConcurrentDNSDetector {
  return new ConcurrentDNSDetector(providers, config);
}

/**
 * Utility function for quick concurrent DNS detection.
 * Results are cached per domain for a short TTL to avoid repeated lookups.
 */
const DNS_RESULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DNS_RESULT_CACHE_MAX_DEFAULT = 256;
let dnsResultCacheMax = DNS_RESULT_CACHE_MAX_DEFAULT;
const dnsResultCache = new Map<string, { expires: number; result: ConcurrentDNSResult }>();

let cachedDetectorProviders: EmailProvider[] | null = null;
let cachedDetectorKey = '';
let cachedDetector: ConcurrentDNSDetector | null = null;
const providerSetIds = new WeakMap<EmailProvider[], number>();
let nextProviderSetId = 1;

function providerSetId(providers: EmailProvider[]): number {
  const existing = providerSetIds.get(providers);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextProviderSetId++;
  providerSetIds.set(providers, id);
  return id;
}

export function clearDnsResultCache(): void {
  dnsResultCache.clear();
  cachedDetectorProviders = null;
  cachedDetectorKey = '';
  cachedDetector = null;
}

/** Test-only: shrink the DNS result cache so eviction can be asserted cheaply. */
export function setDnsResultCacheMaxForTests(max: number): void {
  dnsResultCacheMax = max > 0 ? max : DNS_RESULT_CACHE_MAX_DEFAULT;
}

function detectorConfigKey(config?: Partial<ConcurrentDNSConfig>): string {
  return `${config?.timeout ?? DEFAULT_CONFIG.timeout}|${config?.enableParallel !== false}|${!!config?.collectDebugInfo}|${config?.prioritizeMX !== false}|${config?.fallbackToSequential !== false}`;
}

function getCachedDetector(
  providers: EmailProvider[],
  config?: Partial<ConcurrentDNSConfig>
): ConcurrentDNSDetector {
  const configKey = detectorConfigKey(config);
  if (cachedDetector && cachedDetectorProviders === providers && cachedDetectorKey === configKey) {
    return cachedDetector;
  }
  cachedDetector = createConcurrentDNSDetector(providers, config);
  cachedDetectorProviders = providers;
  cachedDetectorKey = configKey;
  return cachedDetector;
}

function pruneDnsResultCache(now: number): void {
  if (dnsResultCache.size < dnsResultCacheMax) {
    return;
  }
  for (const [key, entry] of dnsResultCache) {
    if (entry.expires <= now) {
      dnsResultCache.delete(key);
    }
  }
  while (dnsResultCache.size >= dnsResultCacheMax) {
    const oldest = dnsResultCache.keys().next().value;
    if (oldest === undefined) break;
    dnsResultCache.delete(oldest);
  }
}

export async function detectProviderConcurrent(
  domain: string,
  providers: EmailProvider[],
  config?: Partial<ConcurrentDNSConfig>
): Promise<ConcurrentDNSResult> {
  const normalizedDomain = domain.toLowerCase().trim().replace(/\.+$/, '');
  const cacheKey = `${providerSetId(providers)}|${normalizedDomain}|${config?.timeout ?? DEFAULT_CONFIG.timeout}|${config?.enableParallel !== false}|${!!config?.collectDebugInfo}`;
  const now = Date.now();
  const cached = dnsResultCache.get(cacheKey);
  if (cached && cached.expires > now) {
    return cached.result;
  }

  const detector = getCachedDetector(providers, config);
  const result = await detector.detectProvider(normalizedDomain);
  pruneDnsResultCache(now);
  dnsResultCache.set(cacheKey, {
    expires: now + DNS_RESULT_CACHE_TTL_MS,
    result
  });
  return result;
}