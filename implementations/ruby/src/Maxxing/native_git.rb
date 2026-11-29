require 'fiddle'
require_relative 'native_command'

class NativeGit
  class Error < StandardError; end

  GIT = '/Library/Developer/CommandLineTools/usr/bin/git'.freeze
  MAIN = 'refs/heads/main'.freeze
  RUBY_ROOT = %w[implementations ruby src Maxxing].map(&:freeze).freeze
  OID = /\A[0-9a-f]{40}\z/n.freeze
  OUTPUT_LIMIT = 16 * 1024 * 1024
  ACL_TYPE_EXTENDED = 0x100
  ENVIRONMENT = {
    'GIT_CONFIG_NOSYSTEM' => '1',
    'GIT_CONFIG_SYSTEM' => '/dev/null',
    'GIT_CONFIG_GLOBAL' => '/dev/null',
    'GIT_ATTR_NOSYSTEM' => '1',
    'GIT_NO_REPLACE_OBJECTS' => '1',
    'GIT_NO_LAZY_FETCH' => '1',
    'GIT_TERMINAL_PROMPT' => '0',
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
    result = NativeCommand.run([GIT, *OPTIONS, *args], chdir: directory,
                               env: ENVIRONMENT, stdin: stdin, output_limit: OUTPUT_LIMIT)
    unless accepted.include?(result.status.exitstatus)
      raise Error, "git #{args.first} failed (#{result.status}): #{result.stderr.inspect}"
    end
    result
  rescue NativeCommand::TimeoutError, NativeCommand::OutputLimitError => error
    raise Error, "git #{args.first}: #{error.message}"
  end

  def initialize(directory)
    @directory = File.expand_path(directory).freeze
    @commit = validate_target.freeze
    @entries = read_tree(@commit).freeze
  end

  def read_blob(path)
    oid, mode = @entries.fetch(path.b) { raise Error, "not a regular snapshot path: #{path.inspect}" }
    validate_store_configuration
    Blob.new(oid, mode, git('cat-file', 'blob', oid).freeze).freeze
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
    @acl_free.call(acl)
    raise Error, "unsupported ACL on Git path: #{path.inspect}"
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
      if !directory && components.length > RUBY_ROOT.length && components.take(RUBY_ROOT.length) == RUBY_ROOT
        entries[path] = [match[2].freeze, mode].freeze
      end
    end
    entries
  end

  def unsafe_component?(part)
    !/\A[ -~]+\z/n.match?(part) || part.end_with?('.', ' ') ||
      part.include?('\\') || part.include?(':') || /\A(?:\.git|git~[0-9]+)\z/in.match?(part)
  end
end
