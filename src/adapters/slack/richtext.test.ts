import { describe, expect, test } from 'bun:test'
import { plainBlocks, toRichText, type RichTextPart } from './richtext.ts'

const parts = (text: string): RichTextPart[] => toRichText(text)[0]!.elements
const section = (text: string) => {
  const [first, ...rest] = parts(text)
  expect(rest).toEqual([])
  expect(first!.type).toBe('rich_text_section')
  return first!.elements
}

describe('toRichText (6.2 Drafts)', () => {
  test('plain text is one section with one text element', () => {
    expect(toRichText('Sounds good, see you then')).toEqual(plainBlocks('Sounds good, see you then'))
  })

  test('newlines are kept inside the text', () => {
    expect(section('line one\nline two\n\nline four')).toEqual([{ type: 'text', text: 'line one\nline two\n\nline four' }])
  })

  test('user, channel, broadcast and user group mentions', () => {
    expect(section('hi <@U0456OTHR>, see <#C0456EFGH|general> <!here> <!subteam^S0123GRP|@team>')).toEqual([
      { type: 'text', text: 'hi ' },
      { type: 'user', user_id: 'U0456OTHR' },
      { type: 'text', text: ', see ' },
      { type: 'channel', channel_id: 'C0456EFGH' },
      { type: 'text', text: ' ' },
      { type: 'broadcast', range: 'here' },
      { type: 'text', text: ' ' },
      { type: 'usergroup', usergroup_id: 'S0123GRP' },
    ])
  })

  test('labelled links, bare links and trailing punctuation', () => {
    expect(section('docs: <https://example.com/a?b=1&amp;c=2|the guide>, or https://example.com/x_y.')).toEqual([
      { type: 'text', text: 'docs: ' },
      { type: 'link', url: 'https://example.com/a?b=1&c=2', text: 'the guide' },
      { type: 'text', text: ', or ' },
      { type: 'link', url: 'https://example.com/x_y' },
      { type: 'text', text: '.' },
    ])
    expect(section('(see https://example.com/p)')).toEqual([
      { type: 'text', text: '(see ' },
      { type: 'link', url: 'https://example.com/p' },
      { type: 'text', text: ')' },
    ])
  })

  test('simple bold, italic, strike and code', () => {
    expect(section('*yes* _maybe_ ~no~ `npm test`')).toEqual([
      { type: 'text', text: 'yes', style: { bold: true } },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'maybe', style: { italic: true } },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'no', style: { strike: true } },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'npm test', style: { code: true } },
    ])
  })

  test('marks inside words or across lines stay plain', () => {
    expect(section('snake_case_name and 2*3*4')).toEqual([{ type: 'text', text: 'snake_case_name and 2*3*4' }])
    expect(section('*not\nbold*')).toEqual([{ type: 'text', text: '*not\nbold*' }])
  })

  test('code fences become preformatted blocks, their content literal', () => {
    expect(parts('Run this:\n```\nbun test *.ts <@U0456OTHR>\n```\nthen tell me')).toEqual([
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Run this:' }] },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'bun test *.ts <@U0456OTHR>' }] },
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'then tell me' }] },
    ])
  })

  test('an unclosed fence is prose', () => {
    expect(section('three ``` ticks')).toEqual([{ type: 'text', text: 'three ``` ticks' }])
  })

  test('> lines become a quote', () => {
    expect(parts('> you said\n> this\nand I agree')).toEqual([
      { type: 'rich_text_quote', elements: [{ type: 'text', text: 'you said\nthis' }] },
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'and I agree' }] },
    ])
  })

  test('entities are decoded; other angle markup shows its label, else as written', () => {
    expect(section('a &lt;b&gt; &amp; <!date^1700000000^{date}|today> <tel:123>')).toEqual([
      { type: 'text', text: 'a <b> & today <tel:123>' },
    ])
  })

  test('a mention, channel or link inside a style stays one, with the style on it', () => {
    expect(section('*thanks <@U0456OTHR>*')).toEqual([
      { type: 'text', text: 'thanks ', style: { bold: true } }, { type: 'user', user_id: 'U0456OTHR', style: { bold: true } },
    ])
    expect(section('_see <https://a.com|doc>_')).toEqual([
      { type: 'text', text: 'see ', style: { italic: true } }, { type: 'link', url: 'https://a.com', text: 'doc', style: { italic: true } },
    ])
    expect(section('~in <#C0456EFGH> &amp; more~')).toEqual([
      { type: 'text', text: 'in ', style: { strike: true } }, { type: 'channel', channel_id: 'C0456EFGH', style: { strike: true } },
      { type: 'text', text: ' & more', style: { strike: true } },
    ])
  })

  test('styles nest; a link with underscores inside italic or bold is one link', () => {
    expect(section('*_both_*')).toEqual([{ type: 'text', text: 'both', style: { bold: true, italic: true } }])
    expect(section('_read <https://a.com/a_b_c|the doc>_')).toEqual([
      { type: 'text', text: 'read ', style: { italic: true } },
      { type: 'link', url: 'https://a.com/a_b_c', text: 'the doc', style: { italic: true } },
    ])
    expect(section('*see https://a.com/x_y_z now*')).toEqual([
      { type: 'text', text: 'see ', style: { bold: true } }, { type: 'link', url: 'https://a.com/x_y_z', style: { bold: true } },
      { type: 'text', text: ' now', style: { bold: true } },
    ])
  })

  test('an unclosed style mark before many mentions parses fast (no runaway backtracking)', () => {
    for (const text of ['~30 people: ' + '<@U0456OTHR> '.repeat(40), '*x ' + '<a> '.repeat(40), '_' + '<b|c> x '.repeat(40)]) {
      const t = performance.now()
      toRichText(text)
      expect(performance.now() - t).toBeLessThan(50)
    }
    expect(section('a < b and *c <@U0456OTHR>*')).toEqual([
      { type: 'text', text: 'a < b and ' }, { type: 'text', text: 'c ', style: { bold: true } },
      { type: 'user', user_id: 'U0456OTHR', style: { bold: true } },
    ])
  })

  test('empty text still makes one valid block', () => {
    expect(toRichText('')).toEqual(plainBlocks(''))
  })
})
