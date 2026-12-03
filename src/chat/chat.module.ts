import { GenerationController } from './generations/generation.controller';
import { GenerationRepository } from './generations/generation.repository';
import { GenerationWorker } from './generations/generation.worker';
import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ChatController } from './chat.controller';
import { ChatService } from './services/chat.service';
import { ChatOrchestrationService } from './services/chat-orchestration.service';
import { ResourceSelectionService } from './services/resource-selection.service';
import { VectorChunkSelectionService } from './services/vector-chunk-selection.service';
import { ResourceContentService } from './services/resource-content.service';
import { ChatStreamTransport } from './services/chat-stream.transport';
import { AuthModule } from '../auth/auth.module';
import { McpModule } from '../mcp/mcp.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { EmbeddingModule } from '../embedding/embedding.module';
import { UsageModule } from '../usage/usage.module';
import { UnansweredQuestionsModule } from '../unanswered-questions/unanswered-questions.module';
import { LLM_CLIENT } from './llm/llm-client.interface';
import { llmClientProvider } from './llm/llm-client.provider';
import { AgentLoopService } from './agent/agent-loop.service';
import { SearchDocumentsTool } from './agent/tools/search-documents.tool';
import { ZiggleNoticeClient } from './agent/tools/ziggle/ziggle-notice.client';
import { SearchNoticesTool } from './agent/tools/ziggle/search-notices.tool';
import { GetNoticeTool } from './agent/tools/ziggle/get-notice.tool';
import { WebSearchClient } from './agent/tools/web/web-search.client';
import {
  PlatformAuthController,
  PlatformChatController,
} from '../platform-chat/platform.controller';
import { PlatformAuthService } from '../platform-chat/platform-auth.service';
import { PlatformSessionGuard } from '../platform-chat/platform-session.guard';
import { PlatformChatService } from '../platform-chat/platform-chat.service';
import { PlatformImageService } from '../platform-chat/platform-image.service';
import { SearchWebTool } from './agent/tools/web/search-web.tool';

@Module({
  imports: [
    HttpModule,
    AuthModule,
    McpModule,
    RetrievalModule,
    EmbeddingModule,
    UsageModule,
    UnansweredQuestionsModule,
  ],
  controllers: [
    GenerationController,
    ChatController,
    PlatformAuthController,
    PlatformChatController,
  ],
  providers: [
    GenerationRepository,
    GenerationWorker,
    ChatService,
    llmClientProvider,
    ResourceSelectionService,
    VectorChunkSelectionService,
    ResourceContentService,
    ChatStreamTransport,
    SearchDocumentsTool,
    ZiggleNoticeClient,
    SearchNoticesTool,
    GetNoticeTool,
    WebSearchClient,
    SearchWebTool,
    AgentLoopService,
    ChatOrchestrationService,
    PlatformAuthService,
    PlatformSessionGuard,
    PlatformChatService,
    PlatformImageService,
  ],
  exports: [LLM_CLIENT],
})
export class ChatModule {}
