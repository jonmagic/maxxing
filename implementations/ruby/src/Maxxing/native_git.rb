require 'fiddle'
require_relative 'native_command'
require_relative 'native_contracts'

class NativeGit
  class Error < StandardError; end

  GIT = '/Library/Developer/CommandLineTools/usr/bin/git'.freeze
  MAIN = 'refs/heads/main'.freeze
  RUBY_ROOT = NativeContracts::ROOTS.fetch('ruby')
  OID = /\A[0-9a-f]{40}\z/n.freeze
  OUTPUT_LIMIT = 16 * 1024 * 1024
  ACL_TYPE_EXTENDED = 0x100
  ACL_FIRST_ENTRY = 0
  ACL_NEXT_ENTRY = -1
  ACL_EXTENDED_DENY = 2
  ENVIRONMENT = {
    'GIT_CONFIG_NOSYSTEM' => '1',
    'GIT_CONFIG_SYSTEM' => '/dev/null',
    'GIT_CONFIG_GLOBAL' => '/dev/null',
    'GIT_ATTR_NOSYSTEM' => '1',
    'GIT_NO_REPLACE_OBJECTS' => '1',
    'GIT_NO_LAZY_FETCH' => '1',
    'GIT_TERMINAL_PROMPT' => '0',
    'GIT_AUTHOR_NAME' => 'Maxxing',
    'GIT_AUTHOR_EMAIL' => 'maxxing@example.invalid',
    'GIT_COMMITTER_NAME' => 'Maxxing',
    'GIT_COMMITTER_EMAIL' => 'maxxing@example.invalid',
    'LC_ALL' => 'C'
  }.freeze
  OPTIONS = ['--no-pager', '-c', 'core.hooksPath=/dev/null',
             '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgSign=false',
             '-c', 'tag.gpgSign=false', '-c', 'core.logAllRefUpdates=false'].map(&:freeze).freeze
  FORBIDDEN_STORAGE = %w[commondir gitdir worktrees shallow
                         info/grafts objects/info/alternates objects/info/http-alternates
                         refs/replace].map(&:freeze).freeze
  LEGACY_REMOTE_DIRECTORIES = %w[remotes branches].map(&:freeze).freeze
  LOCAL_CONFIG = {
    'core.repositoryformatversion' => %w[0 1],
    'core.filemode' => %w[true false],
    'core.bare' => %w[true],
    'core.logallrefupdates' => %w[true false],
    'core.ignorecase' => %w[true false],
    'core.precomposeunicode' => %w[true false],
    'extensions.objectformat' => %w[sha1]
  }.each_value { |values| values.each(&:freeze).freeze }.freeze

  Blob = Struct.new(:oid, :mode, :bytes) do
    def executable?
      mode == '100755'
    end
  end

  attr_reader :commit

  def self.run(directory, *args, stdin: ''.b, accepted: [0])
    execute(directory, args, stdin, accepted, ENVIRONMENT)
  end

  def self.execute(directory, args, stdin, accepted, environment)
    result = NativeCommand.run([GIT, *OPTIONS, *args], chdir: directory,
                               env: environment, stdin: stdin, output_limit: OUTPUT_LIMIT)
    unless accepted.include?(result.status.exitstatus)
      raise Error, "git #{args.first} failed (#{result.status}): #{result.stderr.inspect}"
    end
    result
  rescue NativeCommand::TimeoutError, NativeCommand::OutputLimitError => error
    raise Error, "git #{args.first}: #{error.message}"
  end

  private_class_method :execute

  def initialize(directory)
    @directory = File.expand_path(directory).freeze
    @commit = validate_target.freeze
    @entries = read_tree(@commit) { |paths| @snapshot_paths = paths.freeze }.freeze
  end

  def read_blob(path, limit: nil)
    oid, mode = @entries.fetch(path.b) { raise Error, "not a regular snapshot path: #{path.inspect}" }
    validate_store_configuration
    if limit
      size = git('cat-file', '-s', oid)
      unless /\A[0-9]+\n\z/n.match?(size) && size.to_i <= limit
        raise Error, "snapshot blob exceeds byte limit: #{path.inspect}"
      end
    end
    bytes = git('cat-file', 'blob', oid)
    raise Error, "snapshot blob exceeds byte limit: #{path.inspect}" if limit && bytes.bytesize > limit

    Blob.new(oid, mode, bytes.freeze).freeze
  end

  def validate_scope(language, names)
    root = NativeContracts::ROOTS.fetch(language)
    root.each_index do |depth|
      path = root.take(depth + 1).join('/')
      entry = @snapshot_paths[path.downcase]
      next unless entry
      raise Error, "invalid source directory: #{path}" unless entry == [path, true]
    end
    names.each do |path|
      entry = @snapshot_paths[path.downcase]
      unless NativeContracts.source_path?(path, language) && (!entry || entry == [path, false])
        raise Error, "invalid source scope path: #{path.inspect}"
      end
    end
  end

  def regular_paths
    @entries.keys.sort
  end

  def completed?(trailers)
    validate_store_configuration
    keys = %w[Goal-Id Contract-Hash Ambition-Id]
    expected = keys.map { |key| "#{key}: #{trailers.fetch(key)}" }
    # Keep the key in each occurrence so an empty duplicate cannot disappear.
    format = keys.map do |key|
      "%(trailers:key=#{key},only=true,unfold=true,separator=%x0a)"
    end.join('%x00')
    option = "--format=#{format}"
    tip = nul_records(git('show', '-s', '-z', option, @commit))
    raise Error, 'invalid Git tip provenance framing' unless tip.length == keys.length
    return true if tip == expected

    page_size = 32
    skip = 1
    loop do
      fields = nul_records(git('log', '-z', option, "--max-count=#{page_size}", "--skip=#{skip}", @commit))
      count, extra = fields.length.divmod(keys.length)
      raise Error, 'invalid Git history provenance framing' unless extra.zero? && count <= page_size
      return true if fields.each_slice(keys.length).any? { |values| values == expected }
      return false if count < page_size

      skip += page_size
    end
  end

  def stage(writes, workspace, language: 'ruby')
    validate_scope(language, writes.keys)
    validate_store_configuration
    stat = File.lstat(workspace)
    unless File.realpath(workspace) == workspace && stat.directory? && stat.uid == Process.euid &&
           (stat.mode & 07777) == 0700 && Dir.empty?(workspace)
      raise Error, 'staging requires an empty private workspace'
    end

    index = File.join(workspace, 'index')
    indexed = lambda do |*args|
      self.class.send(:execute, @directory, ["--git-dir=#{@directory}", *args], ''.b, [0],
                      ENVIRONMENT.merge('GIT_INDEX_FILE' => index)).stdout
    end
    indexed.call('read-tree', @commit)
    expected = @entries.dup
    folded = writes.keys.map(&:downcase)
    raise Error, 'aliased staging paths' unless folded.uniq == folded

    writes.sort.each do |path, bytes|
      mode = expected.key?(path) ? expected.fetch(path).last : '100644'
      blob = self.class.run(@directory, "--git-dir=#{@directory}", 'hash-object', '-w', '--stdin',
                            '--no-filters', stdin: bytes).stdout.delete_suffix("\n")
      raise Error, 'invalid staged blob ID' unless OID.match?(blob)

      indexed.call('update-index', '--add', '--cacheinfo', "#{mode},#{blob},#{path}")
      expected[path] = [blob, mode]
    end
    tree = indexed.call('write-tree').delete_suffix("\n")
    raise Error, 'invalid candidate tree ID' unless OID.match?(tree)

    changed = nul_records(git('diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only',
                             '-z', @commit, tree))
    unless changed.sort == writes.keys.sort && read_tree(tree) == expected && writes.all? { |path, bytes|
      git('cat-file', 'blob', expected.fetch(path).first) == bytes
    }
      raise Error, 'staged tree differs from approved edits'
    end
    tree
  end

  def candidate_diff(tree)
    validate_store_configuration
    raise Error, 'invalid candidate tree ID' unless OID.match?(tree)

    git('diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff',
        '--no-textconv', '--no-color', '--no-commit-id', @commit, tree)
  end

  def candidate_commit(tree, message)
    validate_store_configuration
    raise Error, 'invalid candidate tree ID' unless OID.match?(tree) && git('cat-file', '-t', tree) == "tree\n"

    oid = self.class.run(@directory, "--git-dir=#{@directory}", 'commit-tree', tree,
                         '-p', @commit, '-F', '-', stdin: message).stdout.delete_suffix("\n")
    raise Error, 'invalid candidate commit ID' unless OID.match?(oid)

    oid
  end

  def compare_and_swap(old_oid, new_oid)
    unless OID.match?(old_oid) && OID.match?(new_oid) && old_oid == @commit
      raise Error, 'compare-and-swap requires the pinned old commit and an explicit new SHA-1'
    end
    raise Error, 'main changed since the snapshot was pinned' unless validate_target == old_oid
    raise Error, 'new object is not a commit' unless git('cat-file', '-t', new_oid) == "commit\n"

    verify_history(new_oid)
    read_tree(new_oid)
    git('update-ref', '--no-deref', MAIN, new_oid, old_oid)
    true
  end

  private

  def git(*args, accepted: [0])
    self.class.run(@directory, "--git-dir=#{@directory}", *args, accepted: accepted).stdout
  end

  def verify_history(oid)
    git('fsck', '--full', '--strict', '--no-reflogs', '--no-dangling', oid)
  end

  def validate_store_configuration
    validate_storage
    # Parse this file without discovering or loading a repository configuration.
    config = self.class.run('/', 'config', '--file', File.join(@directory, 'config'),
                            '--no-includes', '--null', '--list').stdout
    seen = {}
    nul_records(config).each do |entry|
      key, value = entry.split("\n", 2)
      unless LOCAL_CONFIG.fetch(key, []).include?(value) && !seen.key?(key)
        raise Error, "unsupported local Git configuration: #{key.inspect}"
      end
      seen[key] = value
    end
    raise Error, 'target must be bare' unless seen['core.bare'] == 'true'
    raise Error, 'target must use SHA-1' unless git('rev-parse', '--show-object-format') == "sha1\n"
    raise Error, 'replacement refs are not allowed' unless git('for-each-ref', 'refs/replace/').empty?
  end

  def validate_target
    validate_store_configuration
    symbolic = self.class.run(@directory, "--git-dir=#{@directory}", 'symbolic-ref', '--quiet', MAIN,
                              accepted: [0, 1])
    raise Error, 'main must be a direct ref' unless symbolic.status.exitstatus == 1
    oid = git('show-ref', '--verify', '--hash', MAIN).delete_suffix("\n")
    unless OID.match?(oid) && git('cat-file', '-t', oid) == "commit\n"
      raise Error, 'main must point directly to a SHA-1 commit'
    end

    verify_history(oid)
    oid
  end

  def validate_storage
    ancestors = []
    path = @directory
    until File.dirname(path) == path
      path = File.dirname(path)
      ancestors << path
    end
    ancestors.reverse_each { |ancestor| validate_host_ancestor(ancestor) }

    pending = [''.b]
    storage = {}
    until pending.empty?
      relative = pending.pop
      path = relative.empty? ? @directory : File.join(@directory.b, relative)
      raise Error, "non-ASCII Git storage name: #{path.inspect}" unless relative.ascii_only?

      stat = File.lstat(path)
      valid_type = stat.directory? || (!relative.empty? && stat.file?)
      if stat.uid != Process.euid || (stat.mode & 0o022) != 0 || !valid_type
        raise Error, "unsafe Git storage path: #{path.inspect}"
      end
      validate_store_acl(path, stat)
      storage[relative] = stat.directory?
      next unless stat.directory?

      Dir.each_child(path, encoding: Encoding::BINARY) do |name|
        pending << (relative.empty? ? name : File.join(relative, name))
      end
    end
    storage.each do |relative, directory|
      folded = relative.downcase
      top_level, child = folded.split('/', 2)
      if FORBIDDEN_STORAGE.include?(folded) ||
         (LEGACY_REMOTE_DIRECTORIES.include?(top_level) && (child || !directory)) ||
         (folded.start_with?('objects/pack/') && folded.end_with?('.promisor'))
        raise Error, "unsupported Git storage path: #{File.join(@directory.b, relative).inspect}"
      end
    end
  rescue SystemCallError => error
    raise Error, "cannot inspect Git storage: #{error.message}"
  end

  def validate_host_ancestor(path)
    stat = File.lstat(path)
    unless stat.directory? && [0, Process.euid].include?(stat.uid) &&
           ((stat.mode & 0o022).zero? || stat.sticky?)
      raise Error, "unsafe Git directory ancestor: #{path.inspect}"
    end
    @acl_get_link ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_get_link_np'],
                                          [Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_VOIDP)
    acl = @acl_get_link.call(path, ACL_TYPE_EXTENDED)
    errno = Fiddle.last_error
    reject_acl(path, acl, errno)
    verify_identity(path, stat, File.lstat(path))
  end

  def validate_store_acl(path, stat)
    @acl_get_fd ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_get_fd_np'],
                                        [Fiddle::TYPE_INT, Fiddle::TYPE_INT], Fiddle::TYPE_VOIDP)
    File.open(path, File::RDONLY | File::NOFOLLOW | File::NONBLOCK) do |file|
      verify_identity(path, stat, file.stat)
      acl = @acl_get_fd.call(file.fileno, ACL_TYPE_EXTENDED)
      errno = Fiddle.last_error
      reject_acl(path, acl, errno)
      verify_identity(path, stat, File.lstat(path))
    end
  end

  def verify_identity(path, expected, actual)
    unless [actual.dev, actual.ino, actual.mode, actual.uid, actual.gid] ==
           [expected.dev, expected.ino, expected.mode, expected.uid, expected.gid]
      raise Error, "Git path changed during inspection: #{path.inspect}"
    end
  end

  def reject_acl(path, acl, errno)
    if acl.null?
      return if errno == Errno::ENOENT::Errno || (defined?(Errno::ENOATTR) && errno == Errno::ENOATTR::Errno)

      raise Error, "cannot inspect Git path ACL: #{path.inspect} (errno #{errno})"
    end
    @acl_free ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_free'],
                                       [Fiddle::TYPE_VOIDP], Fiddle::TYPE_INT)
    begin
      @acl_valid ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_valid'],
                                          [Fiddle::TYPE_VOIDP], Fiddle::TYPE_INT)
      @acl_get_entry ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_get_entry'],
                                              [Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP],
                                              Fiddle::TYPE_INT)
      @acl_get_tag_type ||= Fiddle::Function.new(Fiddle::Handle::DEFAULT['acl_get_tag_type'],
                                                 [Fiddle::TYPE_VOIDP, Fiddle::TYPE_VOIDP], Fiddle::TYPE_INT)
      unreadable = "cannot inspect Git path ACL: #{path.inspect}"
      raise Error, unreadable unless @acl_valid.call(acl).zero?

      entry = [0].pack('J')
      tag = [0].pack('I')
      selector = ACL_FIRST_ENTRY
      loop do
        result = @acl_get_entry.call(acl, selector, entry)
        errno = Fiddle.last_error
        return if result == -1 && errno == Errno::EINVAL::Errno
        raise Error, "#{unreadable} (enumeration result #{result}, errno #{errno})" unless result.zero?

        address = entry.unpack1('J')
        raise Error, unreadable if address.zero? || !@acl_get_tag_type.call(address, tag).zero?
        unless tag.unpack1('I') == ACL_EXTENDED_DENY
          raise Error, "unsupported ACL on Git path: #{path.inspect}"
        end
        selector = ACL_NEXT_ENTRY
      end
    ensure
      unless @acl_free.call(acl).zero?
        raise Error, "cannot free Git path ACL: #{path.inspect}"
      end
    end
  end

  def nul_records(output)
    return [] if output.empty?
    raise Error, 'unterminated Git record' unless output.end_with?("\0")

    output.split("\0", -1).tap(&:pop)
  end

  def read_tree(oid)
    entries = {}
    paths = {}
    nul_records(git('ls-tree', '-r', '-t', '-z', '--full-tree', oid)).each do |entry|
      header, path = entry.split("\t", 2)
      match = /\A(040000 tree|100644 blob|100755 blob) ([0-9a-f]{40})\z/n.match(header)
      raise Error, "unsupported tree entry: #{entry.inspect}" unless match && path

      components = path.split('/', -1)
      if components.empty? || components.any? { |part| unsafe_component?(part) }
        raise Error, "unsafe snapshot path: #{path.inspect}"
      end
      RUBY_ROOT.each_with_index do |expected, depth|
        actual = components[depth]
        next if actual == expected

        if actual && actual.downcase == expected.downcase
          raise Error, "aliased Ruby root path: #{path.inspect}"
        end
        break
      end
      key = path.downcase
      raise Error, "aliased snapshot path: #{path.inspect}" if paths.key?(key)

      parent = components[0...-1].join('/')
      if !parent.empty? && paths[parent.downcase] != [parent, true]
        raise Error, "invalid snapshot ancestor: #{path.inspect}"
      end
      mode = match[1].split(' ').first.freeze
      directory = mode == '040000'
      paths[key] = [path, directory]
      ruby_source = components.length > RUBY_ROOT.length && components.take(RUBY_ROOT.length) == RUBY_ROOT
      guide = components.last == 'AGENTS.md' && components[0...-1] == RUBY_ROOT.take(components.length - 1)
      ts_root = NativeContracts::ROOTS.fetch('typescript')
      ts_guide = components.last == 'AGENTS.md' && components[0...-1] == ts_root.take(components.length - 1)
      if !directory && (ruby_source || guide || ts_guide || NativeContracts.source_path?(path, 'typescript'))
        entries[path] = [match[2].freeze, mode].freeze
      end
    end
    yield paths if block_given?
    entries
  end

  def unsafe_component?(part)
    !/\A[ -~]+\z/n.match?(part) || part.end_with?('.', ' ') ||
      part.include?('\\') || part.include?(':') || /\A(?:\.git|git~[0-9]+)\z/in.match?(part)
  end
end
