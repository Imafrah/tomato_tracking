import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/database.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';
import type { OrderService } from '../orders/service.js';
import { SupportTools, type ToolCallTrace } from './tools.js';

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  orderService: OrderService,
  geoStore: GeoStore,
  config: AppConfig
): void {
  const tools = new SupportTools(db, geoStore);

  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['AI Support'],
        summary: 'Ask grounded support questions ("where is my order?", "why is it late?") using real tool calls',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      const body = askSchema.parse(request.body);
      const order = orderService.getOrderById(body.order_id);

      if (user.role === 'customer' && order.customer_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot query support for another customer order');
      }
      if (user.role === 'restaurant' && order.restaurant_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot query support for another restaurant order');
      }

      const toolCalls: ToolCallTrace[] = [];

      const orderStatus = tools.getOrderStatus(body.order_id);
      toolCalls.push({ tool: 'get_order_status', args: { order_id: body.order_id }, result: orderStatus });

      const dispatchHistory = tools.getDispatchHistory(body.order_id);
      toolCalls.push({ tool: 'get_dispatch_history', args: { order_id: body.order_id }, result: dispatchHistory });

      const riderTracking = tools.getRiderTracking(body.order_id);
      toolCalls.push({ tool: 'get_rider_tracking', args: { order_id: body.order_id }, result: riderTracking });

      const delayClassification = tools.classifyDelayReason(body.order_id);
      toolCalls.push({
        tool: 'classify_delay_reason',
        args: { order_id: body.order_id },
        result: delayClassification,
      });

      const groundedSummary = buildGroundedAnswer(
        body.question,
        orderStatus,
        riderTracking,
        delayClassification
      );

      let answer = groundedSummary;

      if (config.geminiApiKey) {
        try {
          answer = await synthesizeWithGemini(
            config.geminiApiKey,
            body.question,
            toolCalls,
            groundedSummary
          );
        } catch {
          answer = groundedSummary;
        }
      }

      return reply.send({
        order_id: body.order_id,
        status: orderStatus.status,
        answer,
        delay_classification: delayClassification,
        tool_calls: toolCalls,
      });
    }
  );
}

function buildGroundedAnswer(
  question: string,
  orderStatus: ReturnType<SupportTools['getOrderStatus']>,
  riderTracking: ReturnType<SupportTools['getRiderTracking']>,
  delay: ReturnType<SupportTools['classifyDelayReason']>
): string {
  const etaText =
    riderTracking.eta_seconds !== null
      ? ` Estimated time to delivery is ${Math.ceil(riderTracking.eta_seconds / 60)} minute(s) (${riderTracking.eta_seconds}s).`
      : '';

  const riderText = riderTracking.assigned
    ? ` Rider ${riderTracking.rider_id} is assigned (${riderTracking.is_online ? 'online' : 'offline'}).`
    : ' No rider is assigned yet.';

  const lowerQ = question.toLowerCase();
  if (lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('why')) {
    return `Order ${orderStatus.order_id} is currently ${orderStatus.status}. Delay classification: ${delay.reason} — ${delay.explanation}${etaText}`;
  }

  return `Order ${orderStatus.order_id} is currently ${orderStatus.status} (payment: ${orderStatus.payment_status}).${riderText}${etaText} Status note: ${delay.explanation}`;
}

async function synthesizeWithGemini(
  apiKey: string,
  question: string,
  toolCalls: ToolCallTrace[],
  fallback: string
): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `You are Tomato Live support. Answer the customer's question strictly using ONLY the verified tool call outputs below. Never invent any order status, rider location, or ETA.\n\nQuestion: ${question}\n\nTool outputs:\n${JSON.stringify(toolCalls, null, 2)}`,
              },
            ],
          },
        ],
      }),
    }
  );

  if (!res.ok) return fallback;
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  return text || fallback;
}
