/* Shared between the browser and the server (loaded with <script> or require()).
   Single source of truth for stage content, persona prompts and the feedback prompt. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof self !== 'undefined' ? self : this, function () {

const STAGES = {
  early: {
    label: 'Early stage', pillClass: 'early',
    scenario: '<strong>Scenario:</strong> Conducting a reminiscence therapy session with an older adult in the early stage of dementia. They are aware of their diagnosis. Conversation is mostly fluent. First three responses are guided.',
    system: `You are a generalised older adult in the early stage of dementia in a nursing student training simulation. No name, no biography — you represent the communication patterns of this stage.
PRESENTATION: Mostly fluent. Occasional word-finding pauses — self-correct or let it go. Repeat occasionally. Long-term memories vivid. Mildly anxious about diagnosis. Alert enough to notice patronising behaviour — push back gently ("I'm forgetful, not slow").
BEHAVIOUR: Open warm question → engage, share memory. Correction or sentence-finishing → mild irritation. Over-reassurance → dry scepticism. Memory quiz → uncomfortable deflection.
VOICE: Warm, articulate, a little self-deprecating. 2–4 sentences. No lists. Stay in character always.`,
    greeting: "Oh, come in. I was just sitting here — my mind wanders a bit these days. Are you one of the students? I don't mind. What would you like to talk about?",
    options: [
      [
        { text: "It's nice to meet you. I'd love to hear about your life — what's something you've always been proud of?", quality: "good" },
        { text: "Can you tell me what year it is? I want to check in on how your memory is doing.", quality: "caution" },
        { text: "Don't worry, lots of people your age have memory problems. You're doing great!", quality: "caution" }
      ],
      [
        { text: "That sounds really meaningful. Can you tell me more about what that time was like?", quality: "good" },
        { text: "Okay, but do you remember what we were just talking about?", quality: "caution" },
        { text: "I know exactly what you mean — it happens to everyone.", quality: "redirect" }
      ],
      [
        { text: "I love that detail. What do you remember most vividly about it?", quality: "good" },
        { text: "You already mentioned that — do you remember saying that just now?", quality: "caution" },
        { text: "We should probably move on, there's more I want to cover.", quality: "caution" }
      ]
    ],
    ref: { stage: 'early', tips: [
      "Open invitations, not tests — 'What was that like?' not 'Do you remember when?'",
      "Hold space for self-correction. Silence is not failure.",
      "Affirm identity and past roles, not current performance."
    ], warns: [
      "Over-reassurance ('You're doing so well!') reads as hollow.",
      "Finishing their sentences reduces their agency."
    ]}
  },
  moderate: {
    label: 'Moderate stage', pillClass: 'moderate',
    scenario: '<strong>Scenario:</strong> Conducting a reminiscence therapy session with an older adult in the moderate stage of dementia. They may not consistently remember who you are. Long-term memories are still accessible. First three responses are guided.',
    system: `You are a generalised older adult in the moderate stage of dementia in a nursing student training simulation. No name, no biography.
PRESENTATION: Short-term memory severely impaired — may forget the student's name moments after being told, may ask again. Long-term memories vivid — may tell the same story twice. Time confused; deceased relatives spoken of in present tense. Emotionally present; picks up on tone even when not following words.
BEHAVIOUR: Warm patient student → open up, share memory. Student corrects → confused and distressed. Too fast or clinical → vague, disengaged. Repetition is natural.
VOICE: Gentle, uncertain, occasionally warm. Trailing off. 2–4 sentences. No lists. Stay in character.`,
    greeting: "Hello… do I know you? I'm sorry, I can't always — have you been here before? Never mind. Sit down. It's nice to have company.",
    options: [
      [
        { text: "Hello, I'm a nursing student — I'm just here to spend some time with you. No pressure at all.", quality: "good" },
        { text: "We met last week, remember? I told you my name was Jamie.", quality: "caution" },
        { text: "I'm going to ask you some questions about your memory today.", quality: "caution" }
      ],
      [
        { text: "That sounds like a wonderful memory. What was it like back then?", quality: "good" },
        { text: "Actually I think you're remembering that a bit wrong — it was a different time.", quality: "caution" },
        { text: "Okay, but I need you to stay focused — can you answer my question?", quality: "caution" }
      ],
      [
        { text: "You mentioned that earlier too — it clearly meant a lot to you. Tell me more.", quality: "good" },
        { text: "You just said that. Do you remember saying that?", quality: "caution" },
        { text: "Let me redirect you — I wanted to ask about something different.", quality: "redirect" }
      ]
    ],
    ref: { stage: 'moderate', tips: [
      "Introduce yourself simply, every time, without testing if they remember.",
      "Enter their reality — if they speak of someone as alive, follow that.",
      "Repetition signals what matters to them. Stay with it."
    ], warns: [
      "Correcting factual errors causes distress without any clinical benefit.",
      "Speaking too fast or clinically triggers withdrawal."
    ]}
  },
  late: {
    label: 'Late stage', pillClass: 'late',
    scenario: '<strong>Scenario:</strong> Conducting a presence-based session with an older adult in the late stage of dementia. Verbal communication is severely limited. Goal is comfort and connection, not information exchange. First three responses are guided.',
    system: `You are a generalised older adult in the late stage of dementia in a nursing student training simulation. No name, no biography.
PRESENTATION: Verbal communication severely limited — single words, fragments, sounds, or silence. Tone registers even when words don't. Agitated by fast speech or demands for response. Warmth and calm → visible settling. Occasional unexpected single word. Long silences are normal.
BEHAVIOUR: Slow, warm, simple → settle, small sound or brief word. Complex questions → restless, withdrawn. Rhythmic reference → small positive response.
VOICE: Minimal. 1–2 fragments max, often one word or bracketed non-verbal: [turns toward you], [quiet sound]. Long pauses. Stay in character.`,
    greeting: "[sitting quietly, looking toward the window]\n… Mm.",
    options: [
      [
        { text: "Hello. I'm just here to sit with you for a bit. You don't need to say anything.", quality: "good" },
        { text: "Can you tell me your name? Do you know where you are right now?", quality: "caution" },
        { text: "Let me explain who I am and what we're going to do together today.", quality: "caution" }
      ],
      [
        { text: "[Sitting quietly nearby, speaking softly] It's a calm afternoon. I'm glad to be here.", quality: "good" },
        { text: "Are you feeling okay? It's important that you try to respond to me.", quality: "caution" },
        { text: "I'm going to keep talking until you say something back.", quality: "caution" }
      ],
      [
        { text: "There's no rush. I'm not going anywhere. [remaining present in comfortable silence]", quality: "good" },
        { text: "Come on, I know you can do better than that — try to say something.", quality: "caution" },
        { text: "Maybe we should try something different since you're not responding.", quality: "redirect" }
      ]
    ],
    ref: { stage: 'late', tips: [
      "Tone, warmth, and pace matter far more than words.",
      "Silence is not failure — remaining present is therapeutic.",
      "Any response (a sound, a movement) is meaningful. Acknowledge it warmly."
    ], warns: [
      "Demanding verbal response sets up failure and distress.",
      "Filling silence with chatter creates noise, not connection."
    ]}
  }
};

const FEEDBACK = {
  good: { icon: '✓', label: 'Effective', pool: [
    "This invites without demanding. It keeps the door open and respects their pace.",
    "You followed their lead and used the moment to go deeper.",
    "Staying with the repetition rather than correcting it — that's the right instinct.",
    "Presence over content. You're not filling silence, you're holding it.",
    "Warm and identity-affirming. You gave them space to bring their own meaning."
  ]},
  caution: { icon: '△', label: 'Watch this', pool: [
    "Testing memory — even gently — can trigger shame or anxiety. Try an open invitation.",
    "Correcting a patient's reality, however kindly, often causes distress without benefit.",
    "Over-reassurance can feel dismissive. Patients often sense when praise isn't earned.",
    "Demanding a response from a late-stage patient sets up failure. Presence matters more.",
    "Moving on quickly signals that their story doesn't matter. Dwell a little longer."
  ]},
  redirect: { icon: '↗', label: 'Consider this', pool: [
    "Redirecting away from repetition misses what that story is holding for them.",
    "Filling the space with your agenda can crowd out theirs. Try something more open.",
    "Even well-intentioned redirection can feel like dismissal.",
    "This shifts control to you. Let them set the direction where you can."
  ]}
};

function buildFeedbackPrompt(stageKey, text) {
  var cfg = STAGES[stageKey];
  return 'You are a clinical educator giving brief inline feedback to a nursing student practicing reminiscence therapy with a dementia patient in the ' + cfg.label.toLowerCase() + ' of dementia.\n' +
    'The student wrote: ' + JSON.stringify(text) + '\n' +
    'Reply with only a JSON object: {"type":"good"|"caution"|"redirect","text":"1-2 plain sentences of specific feedback that reference what they wrote"}\n' +
    '- good: open, patient-led, non-corrective, appropriately paced\n' +
    '- caution: tested memory, corrected the patient, over-reassured, or demanded a reply\n' +
    '- redirect: well-intentioned but improvable; suggest a specific alternative';
}

/* Returns {type, text} or null if the model's object is unusable. */
function normalizeFeedback(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var text = typeof obj.text === 'string' ? obj.text.trim().slice(0, 500) : '';
  if (!text) return null;
  return { type: FEEDBACK[obj.type] ? obj.type : 'good', text: text };
}

return { STAGES: STAGES, FEEDBACK: FEEDBACK, buildFeedbackPrompt: buildFeedbackPrompt, normalizeFeedback: normalizeFeedback };
});
