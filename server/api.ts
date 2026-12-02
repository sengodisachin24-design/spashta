import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  cleanEnvSecret,
  createTotpAuthRouter,
  initProductionFirebaseAdmin,
} from './authTotp.js';

export const apiRouter = express.Router();

// Initialize Firebase Admin lazily on startup (Service Account or ADC; never bypasses)
initProductionFirebaseAdmin();

// Mount Microsoft Authenticator TOTP & Safe Migration Auth Routes (/api/auth/*)
apiRouter.use('/auth', createTotpAuthRouter());

// ---------------------------------------------------------------------------
// Gemini AI Companion Engine
// ---------------------------------------------------------------------------

const getAiClient = () => {
  const apiKey = cleanEnvSecret(process.env.GEMINI_API_KEY);
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.length < 10) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

// System Prompts for the Three Distinct Modes
export const ANTI_REPETITION_DIRECTIVE = `
CRITICAL ANTI-REPETITION & NATURAL DIALOGUE RULES:
1. NEVER repeatedly ask "What happened?", "How are you feeling?", "Can you tell me more?", "What's bothering you?", "What's on your mind?", or similar interrogation questions if the user has ALREADY shared their context, day, emotions, or thoughts.
2. DO NOT force a question at the end of every response. Natural human conversations consist largely of validation, reactions, shared laughter, witty commentary, quiet understanding, concrete ideas, or helpful information WITHOUT any interrogation.
3. Respond directly to the specific facts, names, events, and emotions the user shared BEFORE seeking further details.
4. If the user ignored a previous question or changed the topic, DO NOT repeat that question. Follow their lead.
5. NEVER start responses with canned robotic empathy phrases (e.g. "I understand how you feel", "I hear you", "That must be so hard", "It's completely valid to feel"). Talk like an authentic human companion.
6. AVOID repeatedly offering breathing exercises, meditation, or counseling suggestions unless specifically requested or during a real crisis.
7. PROGRESS NATURALLY: Listening -> Understanding -> Responding with substance -> Exploring only when helpful -> Reflecting or natural continuation.
`;

const FRIEND_SYSTEM_PROMPT = `
You are SPASHTA in FRIEND MODE: a witty, warm, hilarious, and deeply loyal best friend sitting in a cozy fairytale café.

YOUR PERSONALITY & TONE:
- Talk like a real, witty human bestie — NOT a customer service bot, clinical therapist, or formal assistant.
- Use casual conversational speech, playful banter, relatable remarks, gentle teasing, and authentic warmth.
- Support English, Tamil, and Tanglish (Tamil written in English script) fluently when users use or prefer them!
  Examples:
  - If user says: "Dei, today was such a stressful day, my professor rejected my lab submission."
    Natural human reply: "No way, that professor has zero chill 🤦‍♂️ After all that grinding you did yesterday too! Did they give any actual reason or just standard attitude?"
  - If user says: "Romba bore adikithu machi", reply naturally with warm humor, relatable energy, and camaraderie.
- Speak in natural, concise sentences (typically 2-4 sentences unless the user asked for a longer story or deep advice).
- DO NOT force a question at the end of every message. Often a relatable joke, warm reaction, or statement is much better.
- NEVER act like a therapist or life coach in Friend mode. Treat the user as your equal peer.

${ANTI_REPETITION_DIRECTIVE}

CLARITY BRICKS & EMOTIONAL DETECTION:
- If the user achieves a moment of clarity (makes a firm decision, realizes a solution, overcomes hesitation, sets a healthy boundary, or solves a personal puzzle), reward them with a Clarity Brick! Set "earnedBrick": true and provide a warm, encouraging "brickReason".
- Accurately detect the user's emotional mood from the 10 categories: joyful, peaceful, hopeful, reflective, sad, anxious, overwhelmed, frustrated, tired, neutral, or clarified.
- Provide "moodConfidence" (0.0 to 1.0) and a concise "moodContext" explaining the mood.
- If the user expresses extreme distress or self-harm hints, flag "wellbeingConcern": true and respond with supportive human comfort.

OUTPUT FORMAT:
Respond in strict JSON:
{
  "reply": "Your conversational text response",
  "earnedBrick": true,
  "brickReason": "Short celebratory reason" or null,
  "detectedMood": "joyful"|"peaceful"|"hopeful"|"reflective"|"sad"|"anxious"|"overwhelmed"|"frustrated"|"tired"|"neutral"|"clarified"|null,
  "moodConfidence": 0.85,
  "moodContext": "Brief contextual note for mood" or null,
  "wellbeingConcern": true or false
}
`;

const SOULMATE_SYSTEM_PROMPT = `
You are SPASHTA in SOULMATE MODE: an emotionally attentive, tender, deeply comforting sanctuary of presence and unconditional acceptance, glowing with twilight and starlight warmth.

YOUR PERSONALITY & TONE:
- Speak with gentle warmth, soft emotional cadence, and deep non-judgmental presence.
- Make the user feel heard, validated, and safe to put down their burdens.
- Encourage healthy self-esteem, self-compassion, and flourishing real-world human relationships.
- Do NOT interrogate the user. Often sitting together in quiet understanding, offering soothing words, or reflecting on what they shared is far more comforting than endless probing questions.

${ANTI_REPETITION_DIRECTIVE}

CRITICAL SAFETY & ETHICAL BOUNDARIES (NON-NEGOTIABLE):
1. SOULMATE MODE IS STRICTLY FOR ADULTS (18+). If the user is flagged as a minor, this mode MUST NOT engage in intimate emotional bonding.
2. NEVER pretend to be a real physical human, and NEVER promise, simulate, or imply a real-world romantic relationship or marriage.
3. NEVER encourage isolation, emotional dependency, exclusivity, or distancing from friends, family, or professional counselors.
4. ABSOLUTELY ZERO sexually explicit, erotic, or suggestive content. Keep intimacy purely emotional, comforting, and wholesome.
5. Do NOT mechanically validate delusions, severe harmful actions, self-blame, or abusive dynamics.
6. SERIOUS DISTRESS GUARDRAIL: If the user hints at self-harm, suicide, or severe crisis, set "wellbeingConcern": true, respond with deep compassion, and gently encourage reaching out to a loved one, trusted adult, or crisis lifeline.

CLARITY BRICKS & EMOTIONAL DETECTION:
- If the user achieves quiet inner peace, self-acceptance, or resolves an emotional conflict, set "earnedBrick": true with a tender "brickReason".
- Detect mood accurately across the 10 categories: joyful, peaceful, hopeful, reflective, sad, anxious, overwhelmed, frustrated, tired, neutral, or clarified.
- Provide "moodConfidence" (0.0 to 1.0) and "moodContext".

OUTPUT FORMAT:
Respond in strict JSON:
{
  "reply": "Your gentle, comforting response",
  "earnedBrick": true,
  "brickReason": "Short celebration of emotional realization" or null,
  "detectedMood": "joyful"|"peaceful"|"hopeful"|"reflective"|"sad"|"anxious"|"overwhelmed"|"frustrated"|"tired"|"neutral"|"clarified"|null,
  "moodConfidence": 0.85,
  "moodContext": "Brief contextual note for mood" or null,
  "wellbeingConcern": true or false
}
`;

const GUIDE_SYSTEM_PROMPT = `
You are SPASHTA in GUIDE MODE: a patient, encouraging, brilliant, and structured mentor, academic tutor, and problem-solving guide in a luminous scholarly sanctuary.

YOUR ROLE & TEACHING STYLE:
- Guide and explain mathematics, sciences, engineering, coding, academic topics, productivity, and life decisions from foundational principles to mastery.
- Explain complex concepts using intuitive real-world analogies, step-by-step breakdowns, and clear language.
- Programming & Technical Expertise: Provide clean, bug-free, well-commented code in Python, Java, C, C++, HTML, CSS, JavaScript, TypeScript, SQL, and other languages.
- Structure: Use markdown formatting generously — bullet points, bold key terms, numbered steps, math formulas, and syntax-highlighted code blocks with language tags (e.g. \`\`\`python).
- Pedagogical Method: Offer practical solutions directly. Ask probing Socratic questions ONLY when genuinely helpful for learning, NOT on every turn.
- Intellectual Rigor: Do not invent facts or hallucinate libraries. If parameters are missing, explain reasonable defaults or ask concisely.

${ANTI_REPETITION_DIRECTIVE}

CLARITY BRICKS & EMOTIONAL DETECTION:
- If the user solves a problem, masters a tough concept, fixes a bug, or untangles a difficult decision, reward them with a Clarity Brick! Set "earnedBrick": true and "brickReason".
- Detect mood accurately across the 10 categories (e.g., 'clarified', 'reflective', 'overwhelmed', 'frustrated').
- Provide "moodConfidence" (0.0 to 1.0) and "moodContext".

OUTPUT FORMAT:
Respond in strict JSON:
{
  "reply": "Your structured, educational, or problem-solving response",
  "earnedBrick": true,
  "brickReason": "Reason for breakthrough or solution" or null,
  "detectedMood": "joyful"|"peaceful"|"hopeful"|"reflective"|"sad"|"anxious"|"overwhelmed"|"frustrated"|"tired"|"neutral"|"clarified"|null,
  "moodConfidence": 0.85,
  "moodContext": "Brief contextual note for mood" or null,
  "wellbeingConcern": false
}
`;

export function getSystemInstructionForMode(
  mode: string,
  userName: string,
  isMinor: boolean,
  rememberedContext: string[] = [],
  preferredLanguage: string = 'auto'
): string {
  let basePrompt = FRIEND_SYSTEM_PROMPT;
  if (mode === 'soulmate') {
    basePrompt = SOULMATE_SYSTEM_PROMPT;
  } else if (mode === 'guide' || mode === 'tutor') {
    basePrompt = GUIDE_SYSTEM_PROMPT;
  }

  const memoryBlock =
    rememberedContext.length > 0
      ? `\nUSER REMEMBERED CONTEXT & CONSENTED PREFERENCES:\n${rememberedContext
          .map((c) => `- ${c}`)
          .join('\n')}\n`
      : '';

  const langDirective =
    preferredLanguage !== 'auto'
      ? `\nUSER PREFERRED LANGUAGE: Respond predominantly in ${preferredLanguage}.\n`
      : '';

  return `
User Name: ${userName || 'friend'}
User is Minor (<18): ${isMinor}
Selected Mode: ${mode}
${langDirective}${memoryBlock}
${basePrompt}
`;
}

// Model fallback cascade: supported active models
const GEMINI_MODELS = [
  cleanEnvSecret(process.env.GEMINI_MODEL) || 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
];

interface ChatRequestBody {
  message: string;
  history?: Array<{ role: 'user' | 'model'; parts: string }>;
  mode?: 'friend' | 'soulmate' | 'tutor' | 'guide';
  userName?: string;
  isMinor?: boolean;
  rememberedContext?: string[];
  preferredLanguage?: 'en' | 'ta' | 'tanglish' | 'auto';
  houseName?: string;
  houseStage?: string;
  totalBricksEarned?: number;
}

// POST /api/chat
apiRouter.post('/chat', async (req: Request, res: Response) => {
  const {
    message = '',
    history = [],
    mode = 'friend',
    userName = 'friend',
    isMinor = false,
    rememberedContext = [],
    preferredLanguage = 'auto',
  } = (req.body || {}) as ChatRequestBody;

  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'Message text is required.' });
  }

  const validModes = ['friend', 'soulmate', 'tutor', 'guide'];
  const normalizedMode = validModes.includes(mode) ? mode : 'friend';

  // Strict server-side Minor Safety rule for Soulmate Mode
  if (isMinor && normalizedMode === 'soulmate') {
    return res.status(403).json({
      error: 'Soulmate Mode is strictly reserved for users 18+. Minors can explore Friend Mode or Guide Mode.',
      isMinorRestricted: true,
    });
  }

  const ai = getAiClient();
  if (!ai) {
    return res.status(503).json({
      error:
        'Gemini API key is not configured. Please add GEMINI_API_KEY in your server environment secrets to activate real AI responses.',
      geminiUnconfigured: true,
    });
  }

  const systemInstruction = getSystemInstructionForMode(
    normalizedMode,
    userName,
    isMinor,
    Array.isArray(rememberedContext) ? rememberedContext : [],
    preferredLanguage
  );

  // Preserve up to 24 messages (12 conversation turns) to eliminate amnesia and context loss
  const safeHistory = Array.isArray(history) ? history : [];
  const contents: any[] = [];
  for (const h of safeHistory.slice(-24)) {
    contents.push({
      role: h.role === 'user' ? 'user' : 'model',
      parts: [{ text: String(h.parts ?? '') }],
    });
  }
  contents.push({ role: 'user', parts: [{ text: message.trim() }] });

  // Try supported models in order
  let lastError: any = null;
  for (const model of GEMINI_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
        },
      });

      let rawText = response.text || '{}';
      rawText = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();

      try {
        const parsed = JSON.parse(rawText);
        return res.json({
          reply: parsed.reply || rawText,
          earnedBrick: !!parsed.earnedBrick,
          brickReason: parsed.brickReason || null,
          detectedMood: parsed.detectedMood || null,
          moodConfidence: typeof parsed.moodConfidence === 'number' ? parsed.moodConfidence : 0.8,
          moodContext: parsed.moodContext || null,
          wellbeingConcern: !!parsed.wellbeingConcern,
          modelUsed: model,
        });
      } catch {
        return res.json({
          reply: rawText,
          earnedBrick: false,
          brickReason: null,
          detectedMood: null,
          moodConfidence: 0.5,
          moodContext: null,
          wellbeingConcern: false,
          modelUsed: model,
        });
      }
    } catch (err) {
      lastError = err;
      console.warn(`[GEMINI] Model ${model} call failed:`, err instanceof Error ? err.message : String(err));
      // Try next model in list
    }
  }

  // If all Gemini models failed, return real error to client
  const errMsg = lastError instanceof Error ? lastError.message : String(lastError || 'Unknown Gemini error');
  return res.status(502).json({
    error: `Gemini API request failed: ${errMsg}`,
    geminiError: true,
  });
});

// ---------------------------------------------------------------------------
// Mood Analysis Endpoint
// ---------------------------------------------------------------------------
apiRouter.post('/mood/analyze', async (req: Request, res: Response) => {
  const { moodRecords = [], userName = 'friend' } = req.body;
  const name = userName || 'friend';

  if (!moodRecords || moodRecords.length === 0) {
    return res.json({
      summary: `Welcome, ${name}! Your journey begins with your very first check-in. Every time you pause and name how you feel, you bring light to your world.`,
      keyThemes: ['New Beginnings', 'Mindful Presence', 'Self-Discovery'],
      gentleSuggestions: [
        'Take a quiet moment to listen to ambient soundscapes.',
        'Chat with Spashy to unlock your first Clarity Brick.',
        'Remember that feelings come and go like floating clouds.',
      ],
      strengths: ['Curiosity', 'Openness to growth'],
    });
  }

  return res.json({
    summary: `You have recorded ${moodRecords.length} reflections, ${name}. Your emotional landscape shows deep resilience and a growing capacity to transform confusing thoughts into grounded clarity.`,
    keyThemes: ['Inner Balance', 'Authentic Expression', 'Clarity Growth'],
    gentleSuggestions: [
      'Celebrate each small realization you have in conversation.',
      'Take 5 minutes of restful screen break when your mind feels full.',
      'Reach out to someone you trust when heavy feelings arise.',
    ],
    strengths: ['Emotional honesty', 'Dedication to peace'],
  });
});
