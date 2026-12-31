import { Client } from 'pg';
import {
  observePostgresListener,
  recordPostgresListenerState,
} from '../../telemetry/database.js';
import {
  invitationEventChannel,
  invitationEventScope,
  membershipEventChannel,
  SyncEventSource,
  type SyncEvents,
} from './sync-events.js';

export class PostgresSyncEvents extends SyncEventSource {
  private client?: Client;
  private starting?: Promise<void>;
  private stopped = false;
  private recovering = false;
  private readonly url: string;
  private readonly events: SyncEvents;

  constructor(url: string, events: SyncEvents) {
    super();
    this.url = url;
    this.events = events;
  }
  ready() {
    if (this.stopped) return Promise.reject(new Error('Sync listener stopped'));
    if (this.starting) return this.starting;
    const client = new Client({
      connectionString: this.url,
      connectionTimeoutMillis: 10000,
      application_name: 'neuton-sync-listener',
      keepAlive: true,
    });
    this.client = client;
    let subscribed = false;
    const lost = () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.starting = undefined;
      if (subscribed) {
        this.recovering = true;
        recordPostgresListenerState('lost');
      }
      this.events.unavailable();
      void client.end().catch(() => undefined);
    };
    client.on('error', lost);
    client.on('end', lost);
    client.on('notification', ({ channel, payload }) => {
      if (
        channel === membershipEventChannel &&
        payload &&
        /^[0-9a-f-]{36}:[0-9a-f-]{36}$/i.test(payload)
      ) {
        this.events.changed(payload, 'access-change');
        return;
      }
      if (!payload || !/^[0-9a-f-]{36}$/i.test(payload)) return;
      if (channel === 'neuton_document_changes') this.events.changed(payload);
      if (channel === invitationEventChannel)
        this.events.changed(invitationEventScope(payload));
    });
    this.starting = (async () => {
      try {
        await observePostgresListener('connect', async () => {
          await client.connect();
        });
        await observePostgresListener('subscribe', async () => {
          await client.query('LISTEN neuton_document_changes');
          await client.query(`LISTEN ${invitationEventChannel}`);
          await client.query(`LISTEN ${membershipEventChannel}`);
          if (this.client !== client || this.stopped) {
            throw new Error('Sync listener disconnected');
          }
        });
        subscribed = true;
        recordPostgresListenerState(this.recovering ? 'recovered' : 'ready');
        this.recovering = false;
        this.events.recovered();
      } catch (error) {
        lost();
        throw error;
      }
    })();
    return this.starting;
  }
  async close() {
    this.stopped = true;
    const client = this.client;
    this.client = undefined;
    this.starting = undefined;
    this.events.unavailable();
    await client?.end();
  }
  async onModuleDestroy() {
    await this.close();
  }
}
