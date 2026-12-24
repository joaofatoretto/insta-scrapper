import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import {
  MCP_APPROVE_MESSAGES_TOOL_INPUT, MCP_AUDIENCE_TOOL_INPUT, MCP_CAMPAIGN_REPORT_TOOL_INPUT, MCP_CAMPAIGN_STATUS_TOOL_INPUT,
  MCP_CHECK_INBOX_TOOL_INPUT, MCP_COMMENTS_TOOL_INPUT, MCP_CONNECTIONS_TOOL_INPUT, MCP_CREATE_CAMPAIGN_TOOL_INPUT, MCP_CREATE_FOLLOW_UP_TOOL_INPUT,
  MCP_DOWNLOAD_TOOL_INPUT, MCP_DRAFT_DM_TOOL_INPUT, MCP_ENGAGE_TOOL_INPUT, MCP_ENRICH_TOOL_INPUT, MCP_EXPORT_LEADS_TOOL_INPUT, MCP_EXPORT_TOOL_INPUT,
  MCP_FILTER_TOOL_INPUT, MCP_JOB_TOOL_INPUTS, MCP_LEAD_TOOL_INPUT, MCP_LIKERS_TOOL_INPUT, MCP_LIST_LEADS_TOOL_INPUT, MCP_NOTE_LEAD_TOOL_INPUT,
  MCP_PAUSE_CAMPAIGN_TOOL_INPUT, MCP_POSTS_TOOL_INPUT, MCP_POST_TOOL_INPUT, MCP_PROFILE_TOOL_INPUT, MCP_READ_THREAD_TOOL_INPUT,
  MCP_RESUME_CAMPAIGN_TOOL_INPUT, MCP_SAVE_LEADS_TOOL_INPUT, MCP_SEARCH_TOOL_INPUT, MCP_SEND_APPROVED_TOOL_INPUT, MCP_SET_STATUS_TOOL_INPUT,
  MCP_SIMILAR_TOOL_INPUT, MCP_SUPPRESS_TOOL_INPUT, MCP_TAGGED_TOOL_INPUT, MCP_TAG_LEAD_TOOL_INPUT, MCP_WRITE_MESSAGES_TOOL_INPUT, toolInputJsonSchema,
} from '@insta/shared';
import { engagedAudienceHandler, getCommentsHandler } from './comments-tool';
import { approveMessagesHandler, campaignReportHandler, campaignStatusHandler, createCampaignHandler, createFollowUpHandler, pauseCampaignHandler, resumeCampaignHandler, writeMessagesHandler } from './campaign-tools';
import { getConnectionsHandler } from './connections-tool';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from './descriptions';
import { getTaggedHandler, similarAccountsHandler } from './discover-tools';
import { downloadMediaHandler } from './download-tool';
import { exportToVideoScriptHandler } from './export-tool';
import { checkInboxHandler, readThreadHandler, suppressHandler } from './inbox-tools';
import { cancelJobHandler, getJobHandler, listJobsHandler, resumeJobHandler } from './job-tools';
import { enrichUsersHandler, filterUsersHandler } from './people-tools';
import { exportLeadsHandler, leadHandler, listLeadsHandler, noteLeadHandler, saveLeadsHandler, setStatusHandler, tagLeadHandler } from './leads-tools';
import { getLikersHandler } from './likers-tool';
import { draftDmHandler, engageHandler, sendApprovedHandler } from './outreach-tools';
import { getPostHandler } from './post-tool';
import { listPostsHandler } from './posts-tool';
import { getProfileHandler } from './profile-tool';
import { searchHandler } from './search-tool';
import { igLimitsHandler, igStatusHandler } from './tools';

export const SERVER_NAME = 'insta';
export const SERVER_VERSION = '0.1.0';

export function createMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  const registered: [string, RegisteredTool][] = [];
  const tool = ((name: string, config: never, cb: never) => {
    const t = server.registerTool(name, config, cb);
    registered.push([name, t]);
    return t;
  }) as typeof server.registerTool;
  tool(
    'ig_status',
    { description: TOOL_DESCRIPTIONS.ig_status },
    () => igStatusHandler(client),
  );
  tool(
    'ig_limits',
    { description: TOOL_DESCRIPTIONS.ig_limits },
    () => igLimitsHandler(client),
  );
  // Jobs (sessão 1.5): só leitura do banco e da fila. Estas tools não começam job (profile_probe e media_probe são diagnóstico,
  // pelo /rpc); quem começa um é get_profile (tipo 'profile', sessão 2.1) e list_posts (tipo 'posts', sessão 2.2).
  tool(
    'get_job',
    { description: TOOL_DESCRIPTIONS.get_job, inputSchema: MCP_JOB_TOOL_INPUTS.get_job },
    (args) => getJobHandler(client, args),
  );
  tool(
    'list_jobs',
    { description: TOOL_DESCRIPTIONS.list_jobs, inputSchema: MCP_JOB_TOOL_INPUTS.list_jobs },
    (args) => listJobsHandler(client, args),
  );
  tool(
    'cancel_job',
    { description: TOOL_DESCRIPTIONS.cancel_job, inputSchema: MCP_JOB_TOOL_INPUTS.cancel_job },
    (args) => cancelJobHandler(client, args),
  );
  tool(
    'resume_job',
    { description: TOOL_DESCRIPTIONS.resume_job, inputSchema: MCP_JOB_TOOL_INPUTS.resume_job },
    (args) => resumeJobHandler(client, args),
  );
  // Leitura (sessões 2.1 a 2.3).
  tool(
    'get_profile',
    { description: TOOL_DESCRIPTIONS.get_profile, inputSchema: MCP_PROFILE_TOOL_INPUT },
    (args) => getProfileHandler(client, args),
  );
  tool(
    'list_posts',
    { description: TOOL_DESCRIPTIONS.list_posts, inputSchema: MCP_POSTS_TOOL_INPUT },
    (args) => listPostsHandler(client, args),
  );
  tool(
    'get_post',
    { description: TOOL_DESCRIPTIONS.get_post, inputSchema: MCP_POST_TOOL_INPUT },
    (args) => getPostHandler(client, args),
  );
  // Busca (sessão 2.4).
  tool(
    'ig_search',
    { description: TOOL_DESCRIPTIONS.ig_search, inputSchema: MCP_SEARCH_TOOL_INPUT },
    (args) => searchHandler(client, args),
  );
  // Contas parecidas e marcações (sessão 4.4).
  tool(
    'similar_accounts',
    { description: TOOL_DESCRIPTIONS.similar_accounts, inputSchema: MCP_SIMILAR_TOOL_INPUT },
    (args) => similarAccountsHandler(client, args),
  );
  tool(
    'get_tagged',
    { description: TOOL_DESCRIPTIONS.get_tagged, inputSchema: MCP_TAGGED_TOOL_INPUT },
    (args) => getTaggedHandler(client, args),
  );
  // Comentários e audiência engajada (sessão 4.1).
  tool(
    'get_comments',
    { description: TOOL_DESCRIPTIONS.get_comments, inputSchema: MCP_COMMENTS_TOOL_INPUT },
    (args) => getCommentsHandler(client, args),
  );
  tool(
    'engaged_audience',
    { description: TOOL_DESCRIPTIONS.engaged_audience, inputSchema: MCP_AUDIENCE_TOOL_INPUT },
    (args) => engagedAudienceHandler(client, args),
  );
  // Curtidas (sessão 4.2).
  tool(
    'get_likers',
    { description: TOOL_DESCRIPTIONS.get_likers, inputSchema: MCP_LIKERS_TOOL_INPUT },
    (args) => getLikersHandler(client, args),
  );
  // Seguidores e seguindo (sessão 4.3).
  for (const [name, list] of [
    ['get_followers', 'followers'],
    ['get_following', 'following'],
  ] as const) {
    tool(
      name,
      { description: TOOL_DESCRIPTIONS[name], inputSchema: MCP_CONNECTIONS_TOOL_INPUT },
      (args) => getConnectionsHandler(client, list, args),
    );
  }
  // Enriquecimento e filtros (sessão 4.5).
  tool(
    'enrich_users',
    { description: TOOL_DESCRIPTIONS.enrich_users, inputSchema: MCP_ENRICH_TOOL_INPUT },
    (args) => enrichUsersHandler(client, args),
  );
  tool(
    'filter_users',
    { description: TOOL_DESCRIPTIONS.filter_users, inputSchema: MCP_FILTER_TOOL_INPUT },
    (args) => filterUsersHandler(client, args),
  );
  // Leads (sessão 5.2): só o banco local. Mudar o status nunca aprova nem envia uma DM (épico 6).
  tool(
    'save_leads',
    { description: TOOL_DESCRIPTIONS.save_leads, inputSchema: MCP_SAVE_LEADS_TOOL_INPUT },
    (args) => saveLeadsHandler(client, args),
  );
  tool(
    'list_leads',
    { description: TOOL_DESCRIPTIONS.list_leads, inputSchema: MCP_LIST_LEADS_TOOL_INPUT },
    (args) => listLeadsHandler(client, args),
  );
  tool(
    'lead',
    { description: TOOL_DESCRIPTIONS.lead, inputSchema: MCP_LEAD_TOOL_INPUT },
    (args) => leadHandler(client, args),
  );
  tool(
    'tag_lead',
    { description: TOOL_DESCRIPTIONS.tag_lead, inputSchema: MCP_TAG_LEAD_TOOL_INPUT },
    (args) => tagLeadHandler(client, args),
  );
  tool(
    'note_lead',
    { description: TOOL_DESCRIPTIONS.note_lead, inputSchema: MCP_NOTE_LEAD_TOOL_INPUT },
    (args) => noteLeadHandler(client, args),
  );
  tool(
    'set_status',
    { description: TOOL_DESCRIPTIONS.set_status, inputSchema: MCP_SET_STATUS_TOOL_INPUT },
    (args) => setStatusHandler(client, args),
  );
  tool(
    'export_leads',
    { description: TOOL_DESCRIPTIONS.export_leads, inputSchema: MCP_EXPORT_LEADS_TOOL_INPUT },
    (args) => exportLeadsHandler(client, args),
  );
  // Mensagens e engajamento (sessão 6.1). Aprovar uma mensagem avulsa não tem tool; as de uma campanha, approve_messages.
  tool(
    'draft_dm',
    { description: TOOL_DESCRIPTIONS.draft_dm, inputSchema: MCP_DRAFT_DM_TOOL_INPUT },
    (args) => draftDmHandler(client, args),
  );
  tool(
    'send_approved',
    { description: TOOL_DESCRIPTIONS.send_approved, inputSchema: MCP_SEND_APPROVED_TOOL_INPUT },
    (args) => sendApprovedHandler(client, args),
  );
  tool(
    'engage',
    { description: TOOL_DESCRIPTIONS.engage, inputSchema: MCP_ENGAGE_TOOL_INPUT },
    (args) => engageHandler(client, args),
  );
  // Campanhas (sessão 6.2).
  tool(
    'create_campaign',
    { description: TOOL_DESCRIPTIONS.create_campaign, inputSchema: MCP_CREATE_CAMPAIGN_TOOL_INPUT },
    (args) => createCampaignHandler(client, args),
  );
  tool(
    'create_follow_up',
    { description: TOOL_DESCRIPTIONS.create_follow_up, inputSchema: MCP_CREATE_FOLLOW_UP_TOOL_INPUT },
    (args) => createFollowUpHandler(client, args),
  );
  tool(
    'write_messages',
    { description: TOOL_DESCRIPTIONS.write_messages, inputSchema: MCP_WRITE_MESSAGES_TOOL_INPUT },
    (args) => writeMessagesHandler(client, args),
  );
  tool(
    'campaign_status',
    { description: TOOL_DESCRIPTIONS.campaign_status, inputSchema: MCP_CAMPAIGN_STATUS_TOOL_INPUT },
    (args) => campaignStatusHandler(client, args),
  );
  tool(
    'approve_messages',
    { description: TOOL_DESCRIPTIONS.approve_messages, inputSchema: MCP_APPROVE_MESSAGES_TOOL_INPUT },
    (args) => approveMessagesHandler(client, args),
  );
  tool(
    'pause_campaign',
    { description: TOOL_DESCRIPTIONS.pause_campaign, inputSchema: MCP_PAUSE_CAMPAIGN_TOOL_INPUT },
    (args) => pauseCampaignHandler(client, args),
  );
  tool(
    'resume_campaign',
    { description: TOOL_DESCRIPTIONS.resume_campaign, inputSchema: MCP_RESUME_CAMPAIGN_TOOL_INPUT },
    (args) => resumeCampaignHandler(client, args),
  );
  tool(
    'campaign_report',
    { description: TOOL_DESCRIPTIONS.campaign_report, inputSchema: MCP_CAMPAIGN_REPORT_TOOL_INPUT },
    (args) => campaignReportHandler(client, args),
  );
  // Inbox e respostas (sessão 6.3).
  tool(
    'check_inbox',
    { description: TOOL_DESCRIPTIONS.check_inbox, inputSchema: MCP_CHECK_INBOX_TOOL_INPUT },
    (args, { signal }) => checkInboxHandler(client, args, signal),
  );
  tool(
    'read_thread',
    { description: TOOL_DESCRIPTIONS.read_thread, inputSchema: MCP_READ_THREAD_TOOL_INPUT },
    (args, { signal }) => readThreadHandler(client, args, signal),
  );
  tool(
    'suppress',
    { description: TOOL_DESCRIPTIONS.suppress, inputSchema: MCP_SUPPRESS_TOOL_INPUT },
    (args) => suppressHandler(client, args),
  );
  // Download de mídia (sessão 3.1).
  tool(
    'download_media',
    { description: TOOL_DESCRIPTIONS.download_media, inputSchema: MCP_DOWNLOAD_TOOL_INPUT },
    (args) => downloadMediaHandler(client, args),
  );
  // Exportação para o video-script (sessão 3.2).
  tool(
    'export_to_video_script',
    { description: TOOL_DESCRIPTIONS.export_to_video_script, inputSchema: MCP_EXPORT_TOOL_INPUT },
    (args) => exportToVideoScriptHandler(client, args),
  );
  // A lista do SDK leva maxLength, maxItems e $schema de cada campo: tokens que não ajudam o modelo. Os tetos seguem valendo na chamada.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: registered.map(([name, t]) => ({ name, description: t.description, inputSchema: toolInputJsonSchema(t.inputSchema) })),
  }));
  return server;
}
