# frozen_string_literal: true

require 'json'
require 'digest/sha2'

module NativeContracts
  class Error < ArgumentError; end

  class UniqueObject < Hash
    def []=(key, value)
      raise Error, "Duplicate JSON key: #{key.inspect}" if key?(key)

      super
    end
  end

  MAX_JSON = 1_048_576
  MAX_FILE = 262_144
  MAX_OUTPUT = 1_048_576
  MAX_LIST = 64
  ROOTS = {
    'ruby' => %w[implementations ruby src Maxxing].map(&:freeze).freeze,
    'typescript' => %w[implementations typescript src Maxxing].map(&:freeze).freeze
  }.freeze
  PATHS = ROOTS.transform_values do |parts|
    extension = parts[1] == 'ruby' ? 'rb' : 'ts'
    /\A#{Regexp.escape(parts.join('/'))}\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.#{extension}\z/n.freeze
  end.freeze
  GOAL_KEYS = %w[id ambitionId title body language editableFiles contextFiles checks].freeze
  ROUTES = { 'builder' => 'openai', 'overflow' => 'copilot', 'reviewer' => 'copilot' }.freeze

  module_function

  def require_valid(condition, message)
    raise Error, message unless condition
  end

  def text(value, limit, label, empty: false)
    require_valid(value.is_a?(String) && value.bytesize <= limit &&
                  (empty || !value.empty?), "Invalid #{label}")
    utf8 = value.dup.force_encoding(Encoding::UTF_8)
    require_valid(utf8.valid_encoding?, "Invalid UTF-8 in #{label}")
    utf8
  end

  def parse(bytes)
    JSON.parse(text(bytes, MAX_JSON, 'JSON'), object_class: UniqueObject,
               max_nesting: 16, allow_nan: false, create_additions: false)
  rescue JSON::ParserError => error
    raise Error, "Invalid JSON: #{error.message}"
  end

  def fields(object, keys, label)
    require_valid(object.is_a?(Hash) && object.size == keys.size &&
                  keys.all? { |key| object.key?(key) }, "Invalid #{label} fields")
  end

  def list(value, label, min: 0)
    require_valid(value.is_a?(Array) && value.size.between?(min, MAX_LIST), "Invalid #{label} list")
    value
  end

  def integer(value, range, label)
    require_valid(value.is_a?(Integer) && range.cover?(value), "Invalid #{label}")
  end

  def source_path?(value, language)
    value.is_a?(String) && value.ascii_only? && PATHS.fetch(language).match?(value.b)
  end

  def path(value, language = 'ruby')
    result = text(value, 255, 'path')
    require_valid(source_path?(result, language), "Invalid #{language} path: #{result.inspect}")
    result
  end

  def scope(goal)
    seen = {}
    %w[editableFiles contextFiles].each do |key|
      list(goal[key], key, min: key == 'editableFiles' ? 1 : 0).each do |value|
        name = path(value, goal.fetch('language'))
        folded = name.downcase
        require_valid(!seen.key?(folded), "Duplicate or aliased scope path: #{name}")
        seen[folded] = name
      end
    end
    seen
  end

  def validate_goal(goal)
    fields(goal, GOAL_KEYS, 'goal')
    %w[id ambitionId].each do |key|
      id = text(goal[key], 128, key)
      require_valid(/\A[A-Za-z0-9][A-Za-z0-9_-]*\z/.match?(id), "Invalid #{key}")
    end
    text(goal['title'], 512, 'title')
    text(goal['body'], 32_768, 'body')
    require_valid(ROOTS.key?(goal['language']), 'Invalid goal language')
    scope(goal)
    list(goal['checks'], 'checks', min: 1).each do |check|
      fields(check, %w[args expectedOutput], 'check')
      list(check['args'], 'check args').each do |arg|
        text(arg, 4096, 'check argument', empty: true)
      end
      text(check['expectedOutput'], 16_384, 'expected output', empty: true)
    end
    goal
  end

  def normalize_flat_manifest(manifest)
    keys = %w[openAiCallsPerDay openAiBuilder copilotBuilder copilotReviewer goals]
    keys << 'retryFailedCandidate' if manifest.key?('retryFailedCandidate')
    fields(manifest, keys, 'manifest')
    budget = manifest['openAiCallsPerDay']
    integer(budget, 0..10, 'openAiCallsPerDay')
    retry_failed = manifest.fetch('retryFailedCandidate', false)
    require_valid(retry_failed.equal?(true) || retry_failed.equal?(false), 'Invalid retryFailedCandidate')
    providers = {}
    { 'builder' => 'openAiBuilder', 'overflow' => 'copilotBuilder', 'reviewer' => 'copilotReviewer' }.each do |role, key|
      route = manifest[key]
      fields(route, %w[provider model effort], key)
      providers[role] = role == 'reviewer' ? route.merge('independent' => true) : route
    end
    { 'providers' => providers, 'allowance' => { 'maxRequests' => budget },
      'retry' => { 'maxAttempts' => retry_failed ? 2 : 1 }, 'goals' => manifest['goals'] }
  end

  def parse_manifest(bytes)
    manifest = parse(bytes)
    if manifest.is_a?(Hash) && manifest.key?('openAiCallsPerDay')
      manifest = normalize_flat_manifest(manifest)
    end
    fields(manifest, %w[providers allowance retry goals], 'manifest')
    providers = manifest['providers']
    fields(providers, ROUTES.keys, 'providers')
    normalized_providers = {}
    ROUTES.each do |role, provider|
      route = providers[role]
      keys = %w[provider model]
      keys << 'effort' if route.is_a?(Hash) && route.key?('effort')
      keys << 'independent' if role == 'reviewer'
      fields(route, keys, role)
      require_valid(route['provider'] == provider, "Invalid #{role} provider")
      text(route['model'], 256, "#{role} model")
      effort = text(route.fetch('effort', 'low'), MAX_JSON, "#{role} effort")
      if role == 'reviewer'
        require_valid(route['independent'].equal?(true), 'Reviewer must be independent')
      end
      normalized_providers[role] = route.merge('effort' => effort)
    end
    fields(manifest['allowance'], %w[maxRequests], 'allowance')
    integer(manifest['allowance']['maxRequests'], 0..1_000_000, 'maxRequests')
    fields(manifest['retry'], %w[maxAttempts], 'retry')
    integer(manifest['retry']['maxAttempts'], 1..100, 'maxAttempts')
    ids = {}
    list(manifest['goals'], 'goals', min: 1).each do |goal|
      validate_goal(goal)
      id = goal['id']
      require_valid(!ids.key?(id), "Duplicate goal id: #{id}")
      ids[id] = true
    end
    manifest.merge('providers' => normalized_providers)
  end

  def goal_hash(goal)
    validate_goal(goal)
    payload = %w[id ambitionId title body].map { |key| text(goal[key], MAX_JSON, key) }
    language = goal.fetch('language')
    payload << language unless language == 'ruby'
    payload << %w[editableFiles contextFiles].map { |key| goal[key].map { |name| path(name, language) }.sort }
    payload << goal['checks'].map do |check|
      [check['args'].map { |arg| text(arg, 4096, 'check argument', empty: true) },
       text(check['expectedOutput'], 16_384, 'expected output', empty: true)]
    end
    Digest::SHA256.hexdigest(JSON.generate(payload))
  end

  def plan_edits(goal, proposal_bytes, sources)
    validate_goal(goal)
    language = goal.fetch('language')
    authorized = goal['editableFiles']
    spellings = scope(goal)
    require_valid(sources.is_a?(Hash) && sources.size <= 2 * MAX_LIST, 'Invalid source map')
    originals = {}
    sources.each do |key, bytes|
      name = path(key, language)
      folded = name.downcase
      require_valid(!spellings.key?(folded) || spellings[folded] == name,
                    "Aliased source path: #{name}")
      spellings[folded] = name
      require_valid(bytes.is_a?(String) && bytes.bytesize <= MAX_FILE, "Invalid source bytes: #{name}")
      originals[name] = bytes.b.freeze
    end
    proposal = parse(proposal_bytes)
    fields(proposal, %w[edits], 'proposal')
    replacements = {}
    creations = {}
    list(proposal['edits'], 'edits', min: 1).each do |edit|
      fields(edit, %w[path old new], 'edit')
      name = path(edit['path'], language)
      require_valid(authorized.include?(name), "Unauthorized edit path: #{name}")
      replacement = text(edit['new'], MAX_FILE, 'replacement', empty: true).b
      source = originals[name]
      if edit['old'].nil?
        require_valid(!source && !creations.key?(name) && !replacements.key?(name),
                      "Conflicting creation: #{name}")
        creations[name] = replacement
        next
      end
      require_valid(source && !creations.key?(name), "Missing original source: #{name}")
      old = text(edit['old'], MAX_FILE, 'old fragment').b
      start = source.index(old)
      require_valid(start && !source.index(old, start + 1), "Expected one byte-exact match: #{name}")
      (replacements[name] ||= []) << [start, start + old.bytesize, replacement]
    end

    outputs = creations
    replacements.each do |name, edits|
      source = originals.fetch(name)
      edits.sort_by!(&:first)
      cursor = 0
      output = ''.b
      edits.each do |start, stop, replacement|
        require_valid(start >= cursor, "Overlapping edits: #{name}")
        output << source.byteslice(cursor, start - cursor) << replacement
        cursor = stop
      end
      output << source.byteslice(cursor, source.bytesize - cursor)
      next if output == source

      outputs[name] = output
    end
    require_valid(!outputs.empty?, 'Unchanged proposal')
    require_valid(outputs.values.all? { |output| output.bytesize <= MAX_FILE } &&
                  outputs.values.sum(&:bytesize) <= MAX_OUTPUT, 'Output exceeds byte limits')
    outputs.each_value(&:freeze)
    outputs.freeze
  end

  def fixture_rejects(label)
    yield
  rescue Error
    return
  else
    raise "Fixture accepted #{label}"
  end

  def fixture
    name = 'implementations/ruby/src/Maxxing/fixture.rb'
    manifest = {
      'providers' => {
        'builder' => { 'provider' => 'openai', 'model' => 'builder' },
        'overflow' => { 'provider' => 'copilot', 'model' => 'overflow' },
        'reviewer' => { 'provider' => 'copilot', 'model' => 'reviewer', 'independent' => true }
      },
      'allowance' => { 'maxRequests' => 10 }, 'retry' => { 'maxAttempts' => 2 },
      'goals' => [{ 'id' => 'fixture', 'ambitionId' => 'fixture', 'title' => 'Fixture',
                    'body' => 'Check contracts', 'language' => 'ruby', 'editableFiles' => [name],
                    'contextFiles' => [], 'checks' => [{ 'args' => ['--version'], 'expectedOutput' => 'version' }] }]
    }
    legacy = parse_manifest(JSON.generate(manifest.merge('allowance' => { 'maxRequests' => 0 })))
    raise 'Legacy zero allowance differs' unless legacy.dig('allowance', 'maxRequests') == 0
    raise 'Legacy effort default differs' unless legacy['providers'].values.all? { |route| route['effort'] == 'low' }
    goal = legacy.fetch('goals').first
    fixture_flat_manifest(goal)
    proposal = lambda do |*pairs|
      JSON.generate('edits' => pairs.map { |old, new_text| { 'path' => name, 'old' => old, 'new' => new_text } })
    end
    create = proposal.call([nil, 'created'])
    raise 'Creation differs' unless plan_edits(goal, create, {}) == { name => 'created' }
    alias_name = name.sub('fixture.rb', 'Fixture.rb')
    fixture_rejects('creation over a source alias') { plan_edits(goal, create, { alias_name => 'existing'.b.freeze }.freeze) }
    sources = { name => "left \u00e9 right".b.freeze }.freeze
    changed = plan_edits(goal, proposal.call(['right', 'R'], ['left', 'L']), sources)
    raise 'Disjoint replacements differ' unless changed[name] == "L \u00e9 R".b
    fixture_rejects('Unicode lookalike') { plan_edits(goal, proposal.call(["e\u0301", 'x']), sources) }
    fixture_rejects('duplicate nested key') { parse('{"edits":[{"old":null,"\u006fld":"x"}]}') }
    fixture_rejects('nested Ruby path') { validate_goal(goal.merge('contextFiles' => [name.sub('fixture.rb', 'sub/fixture.rb')])) }
    fixture_rejects('oversized JSON') { parse(' ' * (MAX_JSON + 1)) }
    fixture_rejects('oversized output') do
      plan_edits(goal, proposal.call(['left', 'x' * MAX_FILE]), sources)
    end
    fixture_output_limits(goal, name)
    manifest['allowance']['maxRequests'] += 1
    manifest['retry']['maxAttempts'] += 1
    manifest['providers']['builder']['model'] = 'another-model'
    manifest['goals'] = [goal.to_a.reverse.to_h]
    reordered = parse_manifest(JSON.generate(manifest)).fetch('goals').first
    raise 'Goal hash depends on routing or key order' unless goal_hash(goal) == goal_hash(reordered)
    raise 'Goal hash ignores body' if goal_hash(goal) == goal_hash(goal.merge('body' => 'Changed'))
    puts 'PASS RubyNativeContracts'
  end

  def fixture_flat_manifest(goal)
    campaign_goal = goal.merge(
      'id' => 'ruby-native-manifest-routing', 'ambitionId' => 'multilingual-self-host',
      'title' => 'Accept the shared campaign manifest through the Ruby queue parser',
      'body' => 'Accept the flat campaign manifest and normalize provider routing.',
      'editableFiles' => ['implementations/ruby/src/Maxxing/native_contracts.rb'],
      'checks' => [{ 'args' => ['--version'], 'expectedOutput' => 'maxxing-ruby 0.1.0' },
                   { 'args' => ['--fixture-native-contracts'], 'expectedOutput' => 'PASS RubyNativeContracts' }]
    )
    flat = {
      'openAiCallsPerDay' => 0,
      'openAiBuilder' => { 'provider' => 'openai', 'model' => 'gpt-5.2', 'effort' => 'high' },
      'copilotBuilder' => { 'provider' => 'copilot', 'model' => 'gpt-5.2', 'effort' => 'low' },
      'copilotReviewer' => { 'provider' => 'copilot', 'model' => 'gpt-5.2', 'effort' => 'medium' },
      'retryFailedCandidate' => true,
      'goals' => [campaign_goal]
    }
    normalized = parse_manifest(JSON.generate(flat))
    expected = {
      'providers' => { 'builder' => flat['openAiBuilder'], 'overflow' => flat['copilotBuilder'],
                       'reviewer' => flat['copilotReviewer'].merge('independent' => true) },
      'allowance' => { 'maxRequests' => 0 }, 'retry' => { 'maxAttempts' => 2 }, 'goals' => [campaign_goal]
    }
    raise 'Flat campaign normalization differs' unless normalized == expected

    without_retry = flat.reject { |key, _| key == 'retryFailedCandidate' }
    [without_retry, flat.merge('retryFailedCandidate' => false)].each do |candidate|
      raise 'Flat retry disabled differs' unless parse_manifest(JSON.generate(candidate)).dig('retry', 'maxAttempts') == 1
    end
    invalid = {
      'negative flat budget' => flat.merge('openAiCallsPerDay' => -1),
      'excessive flat budget' => flat.merge('openAiCallsPerDay' => 11),
      'noninteger flat budget' => flat.merge('openAiCallsPerDay' => 0.0),
      'unknown flat manifest field' => flat.merge('extra' => true),
      'mixed manifest schemas' => flat.merge('allowance' => { 'maxRequests' => 0 }),
      'nonboolean flat retry' => flat.merge('retryFailedCandidate' => nil),
      'unknown flat route field' => flat.merge('copilotReviewer' => expected['providers']['reviewer']),
      'wrong flat route provider' => flat.merge('openAiBuilder' => flat['copilotBuilder']),
      'empty flat effort' => flat.merge('openAiBuilder' => flat['openAiBuilder'].merge('effort' => ''))
    }
    invalid.each do |label, candidate|
      fixture_rejects(label) { parse_manifest(JSON.generate(candidate)) }
    end
    fixture_rejects('duplicate flat budget') do
      parse_manifest(JSON.generate(flat).sub('{', '{"openAiCallsPerDay":0,'))
    end
  end

  def fixture_output_limits(goal, name)
    paths = (1..4).map { |index| name.sub('fixture.rb', "fixture#{index}.rb") }
    scoped_goal = goal.merge('editableFiles' => paths + [name])
    tail = 'x'.b * (MAX_FILE - 1)
    original = ('a'.b + tail).freeze
    changed = ('b'.b + tail).freeze
    sources = paths.map { |path| [path, original] }.to_h.merge(name => 'a'.b.freeze).freeze
    expected = paths.map { |path| [path, changed] }.to_h
    edits = paths.map { |path| { 'path' => path, 'old' => 'a', 'new' => 'b' } }
    noop = { 'path' => name, 'old' => 'a', 'new' => 'a' }
    [[noop] + edits, edits + [noop]].each do |ordered|
      writes = plan_edits(scoped_goal, JSON.generate('edits' => ordered), sources)
      raise 'Writes at aggregate limit differ' unless writes == expected && writes.values.sum(&:bytesize) == MAX_OUTPUT
    end
    fixture_rejects('oversized aggregate output') do
      plan_edits(scoped_goal, JSON.generate('edits' => edits + [noop.merge('new' => 'b')]), sources)
    end
    fixture_rejects('no-op-only proposal') do
      plan_edits(scoped_goal, JSON.generate('edits' => [noop]), sources)
    end
  end
end
