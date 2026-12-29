import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { McpResourceService } from './mcp-resource.service';

@Module({
  imports: [HttpModule, RetrievalModule],
  providers: [McpResourceService],
  exports: [McpResourceService],
})
export class McpModule {}
