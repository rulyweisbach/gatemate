import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { json, getUserId, parseBody } from '../lib/http.mjs';

// POST /trips/parse — turn a free-text trip description into AddTrip form
// fields using Claude. The client pre-fills the form with the result; the
// user reviews and saves, so a wrong guess costs nothing.
//
// The Anthropic API key lives in SSM (/gatemate/anthropic-api-key) and is
// read at runtime with a small cache, so adding or rotating the key needs
// no redeploy. Without a key the endpoint answers 503 and the app shows a
// friendly "not set up yet" message.

const ssm = new SSMClient({});
let cachedKey; // undefined = not fetched yet, '' = fetched and absent
let cachedAt = 0;

async function apiKey() {
  const now = Date.now();
  if (cachedKey !== undefined && (cachedKey !== '' || now - cachedAt < 60_000)) return cachedKey;
  try {
    const r = await ssm.send(
      new GetParameterCommand({ Name: '/gatemate/anthropic-api-key', WithDecryption: true })
    );
    cachedKey = r.Parameter?.Value ?? '';
  } catch {
    cachedKey = '';
  }
  cachedAt = now;
  return cachedKey;
}

const EVENT_TYPES = ['concert', 'sport', 'conference', 'other'];
const COMPANIONS = ['solo', 'partner', 'family', 'friends'];
const INTENTS = ['networking', 'friendship', 'shared-travel', 'lounge', 'dating', 'local-guide', 'first-time'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Tool schema = exactly the AddTrip form shape. Forcing tool use makes the
// model return this JSON and nothing else; unknown fields stay empty.
const TRIP_TOOL = {
  name: 'fill_trip_form',
  description: 'Fill the GateMate add-trip form from the traveler’s description.',
  input_schema: {
    type: 'object',
    properties: {
      method: {
        type: 'string',
        enum: ['flight', 'destination', 'planning'],
        description:
          "'flight' when a flight number is given; 'planning' when the trip is an idea without booked dates; otherwise 'destination'.",
      },
      flightNumber: { type: 'string', description: 'Flight code like LY315, empty if none.' },
      destination: { type: 'string', description: 'City or country, in English, empty if unknown.' },
      travelDate: { type: 'string', description: 'Departure date YYYY-MM-DD, empty if unknown.' },
      returnDate: { type: 'string', description: 'Return date YYYY-MM-DD, empty if unknown.' },
      eventType: { type: 'string', enum: [...EVENT_TYPES, ''], description: 'Only when the trip is for an event.' },
      eventName: { type: 'string', description: "Event name like 'AWS re:Invent', empty if none." },
      companionType: { type: 'string', enum: [...COMPANIONS, ''], description: 'Who is traveling.' },
      kidsAges: { type: 'string', description: "Kids' ages like '6, 9', empty if none mentioned." },
      intents: {
        type: 'array',
        items: { type: 'string', enum: INTENTS },
        description: 'What the traveler wants from meeting people, only when clearly implied.',
      },
    },
    required: ['method'],
  },
};

export const handler = async (event) => {
  const userId = getUserId(event);
  if (!userId) return json(401, { error: 'unauthorized' });

  const body = parseBody(event);
  const text = (body?.text || '').toString().trim().slice(0, 2000);
  if (!text) return json(400, { error: 'text is required' });

  const key = await apiKey();
  if (!key) return json(503, { error: 'ai_not_configured' });

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-haiku-5-5',
      max_tokens: 500,
      system:
        `Today is ${today} (Israel). Extract trip details from the traveler's message, which may be in any language. ` +
        `Resolve relative dates ("next Friday", holidays) to concrete dates on or after today. ` +
        `Leave anything not stated empty — never invent details.`,
      messages: [{ role: 'user', content: text }],
      tools: [TRIP_TOOL],
      tool_choice: { type: 'tool', name: 'fill_trip_form' },
    }),
  });

  if (!res.ok) {
    console.error('anthropic error', res.status, await res.text().catch(() => ''));
    return json(502, { error: 'parse_failed' });
  }
  const data = await res.json();
  const raw = data.content?.find((b) => b.type === 'tool_use')?.input ?? {};

  // Never trust model output blindly: clamp every field to the form's domain.
  const str = (v, n = 80) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const date = (v) => (DATE_RE.test(str(v)) ? str(v) : '');
  const oneOf = (v, list) => (list.includes(v) ? v : '');
  const fields = {
    method: oneOf(raw.method, ['flight', 'destination', 'planning']) || 'destination',
    flightNumber: str(raw.flightNumber, 10).toUpperCase().replace(/\s+/g, ''),
    destination: str(raw.destination, 60),
    travelDate: date(raw.travelDate),
    returnDate: date(raw.returnDate),
    eventType: oneOf(raw.eventType, EVENT_TYPES),
    eventName: str(raw.eventName),
    companionType: oneOf(raw.companionType, COMPANIONS),
    kidsAges: str(raw.kidsAges, 40),
    intents: Array.isArray(raw.intents) ? raw.intents.filter((i) => INTENTS.includes(i)).slice(0, 7) : [],
  };
  if (fields.flightNumber && fields.method !== 'planning') fields.method = 'flight';
  if (!fields.flightNumber && fields.method === 'flight') fields.method = 'destination';

  return json(200, { fields });
};
