require 'json'
require_relative 'native_command'

module NativeInference
  class Error < StandardError; end

  PROMPT_LIMIT = { 'openai' => 48_000, 'copilot' => 72_000 }.freeze
  OUTPUT_LIMIT = 1024 * 1024
  NEUTRAL_ENV = %w[PATH HOME USER LOGNAME LANG LC_ALL TMPDIR].freeze
  COPILOT_METADATA = %w[
    session.start session.info session.mcp_servers_loaded session.tools_updated
    instruction.update user.message assistant.turn_start model.call_start
    model.call_finished model.call_final_result assistant.turn_end
    session.usage_checkpoint assistant.idle
  ].freeze

  module_function

  def run(provider:, model:, effort:, prompt:, timeout: 120)
    limit = PROMPT_LIMIT.fetch(provider) { raise ArgumentError, 'unknown inference provider' }
    unless [model, effort].all? { |value| value.is_a?(String) && value.match?(/\A[a-zA-Z0-9][a-zA-Z0-9._:\/-]*\z/) }
      raise ArgumentError, 'invalid model or effort'
    end
    input = prompt.dup.force_encoding(Encoding::UTF_8)
    unless input.valid_encoding? && input.bytesize <= limit
      raise ArgumentError, "prompt must be UTF-8 and at most #{limit} bytes"
    end

    workspace do |directory|
      env = ENV.to_h.select { |key, _| NEUTRAL_ENV.include?(key) }
      answer_path = File.join(directory, 'answer')
      if provider == 'openai'
        %w[CODEX_HOME OPENAI_API_KEY].each { |key| env[key] = ENV[key] if ENV.key?(key) }
        argv = codex_argv(model, effort, answer_path)
      else
        env['COPILOT_GITHUB_TOKEN'] = ENV['COPILOT_GITHUB_TOKEN'] if ENV.key?('COPILOT_GITHUB_TOKEN')
        env['COPILOT_HOME'] = File.join(directory, 'home')
        env['COPILOT_CACHE_HOME'] = File.join(directory, 'cache')
        Dir.mkdir(env.fetch('COPILOT_HOME'), 0700)
        Dir.mkdir(env.fetch('COPILOT_CACHE_HOME'), 0700)
        env['COPILOT_PLUGIN_DIR_ONLY'] = 'true'
        env['COPILOT_DISABLE_LOGIN_SHELL_ENV'] = 'true'
        argv = copilot_argv(model, effort)
      end
      result = NativeCommand.run(argv, chdir: directory, env: env, stdin: input,
                                 timeout: timeout, output_limit: OUTPUT_LIMIT)
      raise Error, "#{provider} inference failed (#{result.status})" unless result.status.success?

      provider == 'openai' ? parse_codex(result.stdout, model, answer_path) : parse_copilot(result.stdout, model)
    end
  end

  def codex_argv(model, effort, answer_path)
    ['codex', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
     '--skip-git-repo-check', '--sandbox', 'read-only', '--disable', 'shell_tool',
     '--disable', 'hooks', '--disable', 'plugins', '--disable', 'multi_agent_v2',
     '--enable', 'skip_host_skill_discovery', '-c', 'approval_policy=never',
     '-c', 'web_search=disabled', '-c', "model_reasoning_effort=#{effort}",
     '--model', model, '--color', 'never', '--json', '--output-last-message', answer_path, '-']
  end

  def copilot_argv(model, effort)
    ['copilot', '--model', model, '--reasoning-effort', effort,
     '--silent', '--output-format', 'json', '--stream', 'off', '--no-color',
     '--no-auto-update', '--no-custom-instructions', '--no-bash-env', '--no-ask-user',
     '--disable-builtin-mcps', '--sync-session=off', '--available-tools=maxxing_no_tools',
     '--deny-tool=shell', '--deny-tool=read', '--deny-tool=write', '--deny-tool=url',
     '--deny-tool=memory', '--disallow-temp-dir', '--max-ai-credits', '30']
  end

  def workspace
    base = File.realpath(ENV.fetch('TMPDIR', '/tmp'))
    directory = File.join(base, 'maxxing-inference-' + Random.urandom(16).unpack1('H*'))
    Dir.mkdir(directory, 0700)
    begin
      yield directory
    ensure
      remove_tree(directory)
    end
  end

  def remove_tree(path)
    if File.lstat(path).directory?
      Dir.children(path, encoding: Encoding::BINARY).each { |name| remove_tree(File.join(path.b, name)) }
      Dir.rmdir(path)
    else
      File.unlink(path)
    end
  end

  def events(transcript)
    transcript.each_line do |line|
      event = JSON.parse(line)
      raise Error, 'invalid inference event' unless event.is_a?(Hash)

      yield event
    end
  rescue JSON::ParserError
    raise Error, 'invalid inference JSONL'
  end

  def nonblank?(value)
    value.is_a?(String) && value.match?(/[^[:space:]]/)
  end

  def check_codex_model(value, model)
    case value
    when Hash
      value.each do |key, child|
        if %w[model model_id modelId].include?(key) && child != model
          raise Error, 'unexpected Codex model'
        end
        check_codex_model(child, model)
      end
    when Array
      value.each { |child| check_codex_model(child, model) }
    end
  end

  def parse_codex(transcript, model, answer_path)
    expected = %w[thread.started turn.started item.completed turn.completed]
    index = 0
    answer = nil
    events(transcript) do |event|
      type = event['type']
      raise Error, "unexpected Codex event: #{type.inspect}" unless expected[index] && type == expected[index]

      check_codex_model(event, model)
      if type == 'item.completed'
        item = event['item']
        raise Error, 'invalid Codex item' unless item.is_a?(Hash)

        text = item['text']
        if item['type'] == 'reasoning'
          unless text.is_a?(String) && text.bytesize <= OUTPUT_LIMIT
            raise Error, 'invalid Codex reasoning text'
          end
          next
        end
        unless item['type'] == 'agent_message' && nonblank?(text)
          raise Error, 'invalid Codex answer item'
        end
        answer = text.b
      end
      index += 1
    end
    raise Error, 'incomplete Codex turn' unless index == expected.length
    raise Error, 'Codex answer exceeds byte limit' if answer.bytesize > OUTPUT_LIMIT

    File.open(answer_path, File::RDONLY | File::NOFOLLOW | File::NONBLOCK) do |file|
      raise Error, 'invalid Codex answer file' unless file.stat.file?
      raise Error, 'Codex answer file does not match the answer event' unless file.binmode.read(OUTPUT_LIMIT + 1) == answer
    end
    answer
  rescue Errno::ENOENT, Errno::ELOOP
    raise Error, 'missing or unsafe Codex answer file'
  end

  def copilot_provider_only?(tools)
    tools.is_a?(Hash) && tools.keys == ['provider'] && nonblank?(tools['provider'])
  end

  def parse_copilot(transcript, model)
    answer = nil
    terminal = false
    events(transcript) do |event|
      type = event['type']
      raise Error, 'event after terminal Copilot result' if terminal

      case type
      when *COPILOT_METADATA
        next
      when 'result'
        data = event['data']
        if !answer || event['is_error'] == true || (data.is_a?(Hash) && data['is_error'] == true)
          raise Error, 'invalid terminal Copilot result'
        end
        terminal = true
      when 'assistant.reasoning'
        data = event['data']
        ids = %w[reasoningId turnId apiCallId]
        flags = %w[rte isByok]
        unless data.is_a?(Hash) && data['content'].is_a?(String) && data['model'] == model &&
               (data.keys - (%w[content model] + ids + flags)).empty? &&
               ids.all? { |key| !data.key?(key) || data[key].is_a?(String) } &&
               flags.all? { |key| !data.key?(key) || [true, false].include?(data[key]) } &&
               event['is_error'] != true
          raise Error, 'invalid Copilot reasoning event'
        end
        next
      when 'assistant.message'
        data = event['data']
        unless data.is_a?(Hash) && data['model'] == model && data['toolRequests'] == []
          raise Error, 'unexpected Copilot model or tools'
        end
        phase = data['phase']
        content = data['content']
        placeholder = phase.nil? && (content.nil? || (content.is_a?(String) && !nonblank?(content)))
        tools = data['serverTools']
        if copilot_provider_only?(tools)
          if placeholder
            raise Error, 'Copilot provider placeholder after answer' if answer

            next
          end
          raise Error, 'unexpected Copilot model or tools' unless phase == 'final_answer'
        elsif data.key?('serverTools') && tools != []
          raise Error, 'unexpected Copilot model or tools'
        end
        next if phase == 'commentary' || placeholder

        unless !answer && (phase.nil? || phase == 'final_answer') && nonblank?(content)
          raise Error, 'invalid or duplicate Copilot answer'
        end
        answer = content.b
      else
        raise Error, "unexpected Copilot event: #{type.inspect}"
      end
    end
    answer || raise(Error, 'missing Copilot answer')
  end

  def fixture_reject
    yield
  rescue Error
    return
  else
    raise 'invalid native inference transcript accepted'
  end

  def fixture_jsonl(records)
    records.map { |record| JSON.generate(record) + "\n" }.join
  end

  def fixture
    model = 'fixture-model'
    answer = "  Rub\u00ed\n"
    expected_argv = %w[copilot --model fixture-model --reasoning-effort high
      --silent --output-format json --stream off --no-color --no-auto-update
      --no-custom-instructions --no-bash-env --no-ask-user --disable-builtin-mcps
      --sync-session=off --available-tools=maxxing_no_tools --deny-tool=shell
      --deny-tool=read --deny-tool=write --deny-tool=url --deny-tool=memory
      --disallow-temp-dir --max-ai-credits 30]
    raise 'wrong Copilot argv' unless copilot_argv(model, 'high') == expected_argv

    expected_codex_argv = ['codex', 'exec', '--ignore-user-config', '--ignore-rules',
      '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
      '--disable', 'shell_tool', '--disable', 'hooks', '--disable', 'plugins',
      '--disable', 'multi_agent_v2', '--enable', 'skip_host_skill_discovery',
      '-c', 'approval_policy=never', '-c', 'web_search=disabled',
      '-c', 'model_reasoning_effort=high', '--model', 'fixture-model',
      '--color', 'never', '--json', '--output-last-message', '/fixture path/answer', '-']
    raise 'wrong Codex argv' unless codex_argv(model, 'high', '/fixture path/answer') == expected_codex_argv

    message = { 'type' => 'assistant.message', 'data' => {
      'model' => model, 'toolRequests' => [], 'serverTools' => [], 'content' => answer, 'phase' => 'final_answer'
    } }
    empty = { 'type' => 'assistant.message', 'data' => {
      'model' => model, 'toolRequests' => [], 'content' => ''
    } }
    before = %w[session.start session.info session.mcp_servers_loaded session.tools_updated
      instruction.update user.message assistant.turn_start model.call_start model.call_finished].map { |type| { 'type' => type, 'data' => {} } }
    after = %w[model.call_final_result assistant.turn_end session.usage_checkpoint assistant.idle result].map { |type| { 'type' => type, 'data' => {} } }
    reasoning_data = { 'content' => 'Preparing the answer.', 'model' => model }
    reasoning_event = { 'type' => 'assistant.reasoning', 'data' => reasoning_data }
    full_reasoning = reasoning_event.merge('data' => reasoning_data.merge(
      'reasoningId' => 'reasoning', 'turnId' => 'turn', 'apiCallId' => 'call', 'rte' => true, 'isByok' => false
    ))
    transcript = before + [empty, full_reasoning, message, reasoning_event] + after
    raise 'wrong Copilot answer bytes' unless parse_copilot(fixture_jsonl(transcript), model) == answer.b

    invalid_reasoning_data = [nil, [], reasoning_data.reject { |key, _| key == 'model' }]
    [{ 'content' => [] }, { 'model' => 'wrong' }, { 'reasoningId' => nil }, { 'turnId' => 1 },
     { 'apiCallId' => false }, { 'rte' => 'true' }, { 'isByok' => 0 }, { 'toolRequests' => [] },
     { 'serverTools' => { 'provider' => 'openai' } }, { 'is_error' => true }, { 'extra' => nil }].each do |fields|
      invalid_reasoning_data << reasoning_data.merge(fields)
    end
    invalid_reasoning_data.each do |data|
      fixture_reject { parse_copilot(fixture_jsonl([reasoning_event.merge('data' => data), message] + after), model) }
    end
    fixture_reject { parse_copilot(fixture_jsonl([reasoning_event.merge('is_error' => true), message] + after), model) }
    fixture_reject { parse_copilot(fixture_jsonl([reasoning_event]), model) }
    fixture_reject { parse_copilot(fixture_jsonl([reasoning_event] + after), model) }
    fixture_reject { parse_copilot(fixture_jsonl(transcript + [reasoning_event]), model) }
    unphased = message.merge('data' => message.fetch('data').reject { |key, _| key == 'phase' })
    raise 'wrong unphased Copilot answer' unless parse_copilot(fixture_jsonl([unphased]), model) == answer.b
    provider_final = <<~'JSONL'
      {"type":"assistant.message","data":{"model":"fixture-model","toolRequests":[],"serverTools":{"provider":"openai"},"content":"  Rub\u00ed\n","phase":"final_answer"}}
    JSONL
    raise 'wrong Copilot provider answer bytes' unless parse_copilot(provider_final, model) == answer.b
    provider_with_tool = <<~'JSONL'
      {"type":"assistant.message","data":{"model":"fixture-model","toolRequests":[],"serverTools":{"provider":"openai","shell":{}},"content":"  Rub\u00ed\n","phase":"final_answer"}}
    JSONL
    fixture_reject { parse_copilot(provider_with_tool, model) }

    tagged_data = empty.fetch('data').merge('serverTools' => { 'provider' => 'openai' })
    tagged_placeholder = empty.merge('data' => tagged_data)
    [nil, " \t\n"].each do |content|
      placeholder = tagged_placeholder.merge('data' => tagged_data.merge('content' => content))
      tagged_transcript = before + [placeholder, message] + after
      raise 'wrong Copilot answer bytes after provider placeholder' unless parse_copilot(fixture_jsonl(tagged_transcript), model) == answer.b
    end
    tagged_nonblank = tagged_placeholder.merge('data' => tagged_data.merge('content' => answer))
    fixture_reject { parse_copilot(fixture_jsonl(before + [tagged_nonblank] + after), model) }
    fixture_reject { parse_copilot(fixture_jsonl(before + [message, tagged_placeholder] + after), model) }
    fixture_reject { parse_copilot(fixture_jsonl(before + [tagged_placeholder] + after), model) }
    [{ 'serverTools' => { 'provider' => 'openai', 'shell' => {} } },
     { 'serverTools' => { 'provider' => ' ' } }, { 'model' => 'wrong' },
     { 'toolRequests' => [{ 'name' => 'shell' }] }].each do |fields|
      invalid_placeholder = tagged_placeholder.merge('data' => tagged_data.merge(fields))
      fixture_reject { parse_copilot(fixture_jsonl(before + [invalid_placeholder, message] + after), model) }
    end

    wrong = empty.merge('data' => empty.fetch('data').merge('model' => 'wrong'))
    tool = { 'type' => 'tool.execution_start', 'data' => {} }
    [[wrong, message], [tool, message], [message, message], [empty]].each do |records|
      fixture_reject { parse_copilot(fixture_jsonl(before + records + after), model) }
    end

    codex = [{ 'type' => 'thread.started', 'thread_id' => 'fixture' },
             { 'type' => 'turn.started' },
             { 'type' => 'item.completed', 'item' => { 'type' => 'agent_message', 'text' => answer } },
             { 'type' => 'turn.completed' }]
    workspace do |directory|
      path = File.join(directory, 'answer')
      reasoning = <<~'JSONL'
        {"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"Preparing the answer."}}
      JSONL
      valid = fixture_jsonl(codex.take(2)) + reasoning + fixture_jsonl(codex.drop(2))
      fixture_reject { parse_codex(valid, model, path) }
      ['', answer.chomp, 'different'].each do |contents|
        File.binwrite(path, contents)
        fixture_reject { parse_codex(valid, model, path) }
      end
      File.binwrite(path, answer)
      raise 'wrong Codex answer bytes' unless parse_codex(valid, model, path) == answer.b
      raw_tool = <<~'JSONL'
        {"type":"item.completed","item":{"id":"item_0","type":"command_execution","text":"Preparing the answer."}}
      JSONL
      fixture_reject { parse_codex(valid.sub(reasoning, raw_tool), model, path) }

      blank = " \t\n"
      blank_turn = codex.dup
      blank_turn[2] = codex[2].merge('item' => codex[2].fetch('item').merge('text' => blank))
      File.binwrite(path, blank)
      fixture_reject { parse_codex(fixture_jsonl(blank_turn), model, path) }
      File.binwrite(path, answer)

      codex.each_index do |index|
        missing = codex.dup
        missing.delete_at(index)
        fixture_reject { parse_codex(fixture_jsonl(missing), model, path) }
      end
      bad_events = [codex[2], { 'type' => 'item.started' }, { 'type' => 'item.updated' },
                    { 'type' => 'error' }, { 'type' => 'model.rerouted' }]
      bad_events.each do |event|
        fixture_reject { parse_codex(fixture_jsonl(codex.dup.insert(3, event)), model, path) }
      end
      [{ 'type' => 'command_execution', 'text' => answer },
       { 'type' => 'agent_message', 'text' => answer, 'model' => 'wrong' }].each do |item|
        fixture_reject do
          parse_codex(fixture_jsonl(codex.dup.fill(codex[2].merge('item' => item), 2, 1)), model, path)
        end
      end
    end
    puts 'PASS RubyNativeInference'
  end
end
