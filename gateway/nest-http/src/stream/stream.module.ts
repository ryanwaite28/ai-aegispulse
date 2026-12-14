// SSE module (FR-SSE-01): the stream controller; the StreamHub is provided by the root module (one per pod).
import { Module } from "@nestjs/common";
import { StreamController } from "./stream.controller.js";

@Module({ controllers: [StreamController] })
export class StreamModule {}
