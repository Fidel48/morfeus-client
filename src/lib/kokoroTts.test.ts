import { describe, it, expect } from 'vitest';
import { cleanTextForSpeech, isConversationalStopPhrase, isLikelySelfEcho, SpeechQueue } from './kokoroTts';

describe('cleanTextForSpeech', () => {
  it('strips emojis and pictographs so TTS does not speak them', () => {
    const input = 'Hello! 😊 Great job on Question 10. ✅ That is correct.';
    const result = cleanTextForSpeech(input);
    expect(result).toBe('Hello! Great job on Question 10. That is correct.');
    expect(result).not.toContain('😊');
    expect(result).not.toContain('✅');
  });

  it('strips warning signs, crosses, and thumbs up', () => {
    const input = '⚠️ Warning: ❌ Incorrect answer. Try again! 👍';
    const result = cleanTextForSpeech(input);
    expect(result).toBe('Warning: Incorrect answer. Try again!');
    expect(result).not.toContain('⚠️');
    expect(result).not.toContain('❌');
    expect(result).not.toContain('👍');
  });

  it('strips text emoticons while keeping alphanumeric letters', () => {
    const input = 'You got it :) Option A. Whole Life Insurance';
    const result = cleanTextForSpeech(input);
    expect(result).toBe('You got it Option A. Whole Life Insurance');
  });

  it('strips markdown bold, italic, and code blocks cleanly', () => {
    const input = 'Here is **Question 11**: What is *irrevocable*? ```python\nprint(1)\n``` Answer below.';
    const result = cleanTextForSpeech(input);
    expect(result).toBe('Here is Question 11: What is irrevocable? Answer below.');
  });

  it('strips Sources headings and markdown source links completely from spoken text', () => {
    const full = `As of today (Wednesday, December 16, 2026), **Bitcoin** is trading at approximately **$43,875**.\n\n### Sources\n- [Bitcoin Price Today: BTC Slides Toward $42,500](https://example.com/btc)\n- [Bitcoin Price Drops Below $45K](https://example.com/btc2)`;
    const result = cleanTextForSpeech(full);
    expect(result).toBe('As of today (Wednesday, December 16, 2026), Bitcoin is trading at approximately $43,875.');
    expect(result).not.toContain('Sources');
    expect(result).not.toContain('Slides Toward');
  });

  it('never speaks Sources heading or links when streaming token-by-token through SpeechQueue', () => {
    const q = new SpeechQueue();
    const spoken: string[] = [];
    // Intercept push to capture every chunk queued for TTS without invoking Tauri
    q.push = (text: string) => {
      const cleaned = cleanTextForSpeech(text);
      if (cleaned) spoken.push(cleaned);
    };

    const chunks = [
      'As of today, Bitcoin is trading at $43,875. ',
      'The price has been under pressure from ETF outflows.\n\n',
      '### ',
      'Sources',
      '\n',
      '- [Bitcoin Price Today: BTC Slides Toward $42,500](https://example.com/1)\n',
      '- [Bitcoin Price Drops Below $45K](https://example.com/2)\n',
    ];
    for (const c of chunks) {
      q.feedToken(c);
    }
    q.flush();

    const combined = spoken.join(' ');
    expect(combined).toContain('Bitcoin is trading at $43,875');
    expect(combined).toContain('ETF outflows');
    expect(combined).not.toContain('Sources');
    expect(combined).not.toContain('Slides Toward');
    expect(combined).not.toContain('Drops Below');
  });
});

describe('isConversationalStopPhrase', () => {
  it('recognizes pure barge-in stop/pause phrases', () => {
    expect(isConversationalStopPhrase('stop')).toBe(true);
    expect(isConversationalStopPhrase('Stop.')).toBe(true);
    expect(isConversationalStopPhrase('Wait!')).toBe(true);
    expect(isConversationalStopPhrase('Hold on')).toBe(true);
    expect(isConversationalStopPhrase('Okay stop')).toBe(true);
    expect(isConversationalStopPhrase('please stop talking')).toBe(true);
    expect(isConversationalStopPhrase('never mind')).toBe(true);
    expect(isConversationalStopPhrase('quiet')).toBe(true);
  });

  it('does NOT misclassify substantive barge-in instructions as stop-only phrases', () => {
    expect(isConversationalStopPhrase('wait, actually check Ethereum instead')).toBe(false);
    expect(isConversationalStopPhrase('stop and explain the second point')).toBe(false);
    expect(isConversationalStopPhrase('hold on what is the weather in Durham')).toBe(false);
    expect(isConversationalStopPhrase('hey Morfeus tell me a joke')).toBe(false);
    expect(isConversationalStopPhrase('')).toBe(false);
  });
});

describe('isLikelySelfEcho', () => {
  it('filters short verbatim echoes of what Morfeus was just saying', () => {
    const aiLine = 'Yes, I can hear you perfectly! What is on your mind?';
    expect(isLikelySelfEcho('Yes', aiLine)).toBe(true);
    expect(isLikelySelfEcho('hear you', aiLine)).toBe(true);
    expect(isLikelySelfEcho('your mind', aiLine)).toBe(true);
  });

  it('never blocks genuine human barge-in utterances or stop commands', () => {
    const aiLine = 'Yes, I can hear you perfectly! Stop by anytime and let me know.';
    expect(isLikelySelfEcho('stop', aiLine)).toBe(false);
    expect(isLikelySelfEcho('wait actually check Bitcoin price', aiLine)).toBe(false);
    expect(isLikelySelfEcho('Hey what is your name', aiLine)).toBe(false);
  });
});

