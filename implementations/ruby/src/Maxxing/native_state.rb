require 'time'
require 'fiddle'

class NativeState
  class Error < StandardError; end

  MAX_LEDGER_BYTES = 1_048_576
  WINDOW = 86_400
  LEDGER = 'openai-reservations'.freeze
  LOCK = 'queue.lock'.freeze
  EVIDENCE = 'evidence'.freeze
  UTC_DATE = /\A[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,7})?(?:Z|\+00:00)\z/n.freeze
  DIRECTORY_FLAGS = File::RDONLY | File::NOFOLLOW | File::NONBLOCK
  CWD_MUTEX = Mutex.new
  FCHDIR = Fiddle::Function.new(Fiddle::Handle::DEFAULT['fchdir'], [Fiddle::TYPE_INT], Fiddle::TYPE_INT)
  private_constant :CWD_MUTEX, :FCHDIR

  def initialize(directory, clock: -> { Time.now })
    @directory = CWD_MUTEX.synchronize { File.expand_path(directory).freeze }
    @clock = clock
    @locked_directories = {}
  end

  def run(limit)
    with_queue_lock do |evidence|
      raise Error, 'OpenAI reservation limit reached' unless reserve(limit)

      yield evidence
    end
  end

  def with_queue_lock
    thread = Thread.current
    raise Error, 'queue.lock is busy' if @locked_directories.key?(thread)

    lock = evidence = nil
    directory = open_directory(@directory)
    in_directory(directory) do
      lock = open_checked(LOCK, File::RDWR, create: true)
      raise Error, 'queue.lock is busy' unless lock.flock(File::LOCK_EX | File::LOCK_NB)

      verify_open(LOCK, lock, false)
      evidence = open_directory(EVIDENCE)
    end
    @locked_directories[thread] = directory
    yield evidence
  ensure
    if directory
      @locked_directories.delete(thread)
      begin
        evidence.close if evidence && !evidence.closed?
      ensure
        begin
          lock.close if lock
        ensure
          directory.close
        end
      end
    end
  end

  def with_attempt(evidence, id)
    attempt = nil
    raise Error, 'invalid attempt ID' unless /\A[0-9a-f]{32}\z/.match?(id)
    raise Error, 'queue.lock is required' unless @locked_directories.key?(Thread.current)

    in_directory(evidence) do
      Dir.mkdir(id, 0700)
      attempt = open_directory(id)
      evidence.fsync
    end
    yield attempt
  ensure
    attempt.close if attempt && !attempt.closed?
  end

  def write_receipt(attempt, name, bytes)
    raise Error, 'invalid receipt name' unless /\A[a-z][a-z0-9-]{0,47}\.[a-z]{1,8}\z/.match?(name)
    raise Error, 'queue.lock is required' unless @locked_directories.key?(Thread.current)

    in_directory(attempt) do
      File.open(name, File::WRONLY | File::CREAT | File::EXCL | File::NOFOLLOW, 0600) do |file|
        verify_open(name, file, false)
        file.binmode
        file.write(bytes)
        file.flush
        file.fsync
        verify_open(name, file, false)
      end
      attempt.fsync
    end
  end

  def reserve(limit)
    raise Error, 'invalid OpenAI reservation limit' unless limit.is_a?(Integer) && limit >= 0
    return false if limit.zero?

    directory = @locked_directories[Thread.current]
    raise Error, 'queue.lock is required to reserve' unless directory

    now = @clock.call.getutc
    contents = in_directory(directory) do
      if entry(LEDGER)
        ledger = open_checked(LEDGER, File::RDONLY)
        begin
          ledger.read(MAX_LEDGER_BYTES + 1) || ''.b
        ensure
          ledger.close
        end
      else
        ''.b
      end
    end
    if contents.bytesize > MAX_LEDGER_BYTES || (!contents.empty? && !contents.end_with?("\n"))
      raise Error, 'invalid OpenAI reservation ledger size or framing'
    end

    cutoff = now - WINDOW
    active = contents.each_line("\n").select { |line| parse_date(line.byteslice(0, line.bytesize - 1)) > cutoff }
    return false if active.size >= limit

    timestamp = now.iso8601(7)
    parse_date(timestamp)
    active << "#{timestamp}\n"
    replacement = active.join
    raise Error, 'OpenAI reservation ledger is full' if replacement.bytesize > MAX_LEDGER_BYTES

    temporary = '.openai-reservations-' + Random.urandom(16).unpack1('H*')
    in_directory(directory) { replace_ledger(directory, temporary, replacement) }
    true
  end

  private

  def change_directory(directory)
    return if FCHDIR.call(directory.fileno).zero?

    raise SystemCallError.new('fchdir', Fiddle.last_error)
  end

  # Only internal relative filesystem operations belong in this process-wide cwd scope.
  def in_directory(directory)
    CWD_MUTEX.synchronize do
      validate(@directory, directory.stat, true)
      File.open('.', DIRECTORY_FLAGS) do |saved|
        begin
          change_directory(directory)
          yield
        ensure
          change_directory(saved)
        end
      end
    end
  end

  def entry(path)
    File.lstat(path)
  rescue Errno::ENOENT
    nil
  end

  def validate(path, stat, directory)
    mode = directory ? 0700 : 0600
    raise Error, "symbolic link in native state: #{path}" if stat.symlink?
    unless directory ? stat.directory? : stat.file?
      raise Error, "invalid native state entry type: #{path}"
    end
    if !directory && stat.nlink != 1
      raise Error, "invalid native state file link count: #{path}"
    end
    unless stat.uid == Process.euid
      raise Error, "invalid native state entry owner: #{path}"
    end
    unless (stat.mode & 07777) == mode
      raise Error, "unsafe native state entry mode: #{path}"
    end
  end

  def verify_open(path, file, directory, before = nil)
    opened = file.stat
    current = File.lstat(path)
    validate(path, opened, directory)
    validate(path, current, directory)
    identity = [opened.dev, opened.ino]
    unless identity == [current.dev, current.ino] && (!before || identity == [before.dev, before.ino])
      raise Error, "native state entry changed while opening: #{path}"
    end
  end

  def open_directory(path)
    begin
      Dir.mkdir(path, 0700)
    rescue Errno::EEXIST
      # An existing directory must pass the same checks as a new one.
    end
    before = File.lstat(path)
    validate(path, before, true)
    file = File.open(path, DIRECTORY_FLAGS)
    verify_open(path, file, true, before)
    verified = true
    file
  ensure
    file.close if file && !verified
  end

  def open_checked(path, flags, create: false)
    flags |= File::NOFOLLOW | File::NONBLOCK
    before = entry(path)
    if !before && create
      begin
        file = File.open(path, flags | File::CREAT | File::EXCL, 0600)
      rescue Errno::EEXIST
        before = File.lstat(path)
      end
    end
    unless file
      raise Error, "missing native state entry: #{path}" unless before

      validate(path, before, false)
      file = File.open(path, flags)
    end
    verify_open(path, file, false, before)
    file.binmode
    verified = true
    file
  ensure
    file.close if file && !verified
  end

  def parse_date(value)
    raise Error, 'invalid OpenAI reservation timestamp' unless UTC_DATE.match?(value)

    time = Time.iso8601(value).utc
    unless time.strftime('%Y-%m-%dT%H:%M:%S') == value.byteslice(0, 19)
      raise Error, 'invalid OpenAI reservation calendar date'
    end
    time
  rescue ArgumentError
    raise Error, 'invalid OpenAI reservation timestamp'
  end

  def replace_ledger(directory, temporary, contents)
    created = false
    File.open(temporary, File::WRONLY | File::CREAT | File::EXCL | File::NOFOLLOW, 0600) do |file|
      created = true
      verify_open(temporary, file, false)
      file.binmode
      file.write(contents)
      file.flush
      file.fsync
      verify_open(temporary, file, false)
      existing = entry(LEDGER)
      validate(LEDGER, existing, false) if existing
      File.rename(temporary, LEDGER)
      created = false
    end
    directory.fsync
  ensure
    File.unlink(temporary) if created
  end

  def self.fixture
    tmpdir = ENV.fetch('TMPDIR', '/tmp')
    unless tmpdir.bytesize.between?(1, 1024) && tmpdir.start_with?('/') && !tmpdir.include?("\0")
      raise Error, 'invalid fixture TMPDIR'
    end
    parent = File.realpath(tmpdir)
    fixture_parent(parent)
    root = File.join(parent, 'maxxing-ruby-state-' + Random.urandom(16).unpack1('H*'))
    Dir.mkdir(root, 0700)
    created = File.lstat(root)
    fixture_assert(created.directory? && created.uid == Process.euid && (created.mode & 07777) == 0700,
                   'unsafe fixture root')
    identity = [created.dev, created.ino]
    begin
      unsafe_parent = File.join(root, 'unsafe-parent')
      Dir.mkdir(unsafe_parent, 0700)
      begin
        File.chmod(0777, unsafe_parent)
        fixture_reject('nonsticky world-writable fixture parent', "unsafe fixture parent: #{unsafe_parent}") do
          fixture_parent(unsafe_parent)
        end
      ensure
        Dir.rmdir(unsafe_parent)
      end

      directory = File.join(root, 'state')
      moved = File.join(root, 'moved')
      ledger = File.join(directory, LEDGER)
      now = Time.utc(2025, 1, 2)
      state = new(directory, clock: -> { now })
      boundary = "2025-01-01T00:00:00.0000000+00:00\n"
      recent = "2025-01-01T00:00:00.0000001Z\n"
      current = "2025-01-02T00:00:00.0000000Z\n"
      state.with_queue_lock do |evidence|
        fixture_assert((evidence.stat.mode & 07777) == 0700, 'evidence permissions')
        fixture_assert((File.stat(File.join(directory, LOCK)).mode & 07777) == 0600, 'lock permissions')
        fixture_reject('queue contention', 'queue.lock is busy') { new(directory).with_queue_lock { } }
        fixture_assert(!state.reserve(0) && !File.exist?(ledger), 'zero limit created ledger')
        fixture_write(ledger, boundary + recent)
        fixture_assert(!state.reserve(0) && File.binread(ledger) == boundary + recent, 'zero limit changed ledger')
        fixture_assert(state.reserve(2) && !state.reserve(2), 'rolling boundary')
        fixture_assert(File.binread(ledger) == recent + current, 'shared ledger format')
        fixture_assert((File.stat(ledger).mode & 07777) == 0600, 'ledger permissions')

        File.binwrite(ledger, "2025-01-01T00:00:00.00000001Z\n")
        begin
          fixture_reject('incompatible timestamp', 'invalid OpenAI reservation timestamp') { state.reserve(3) }
        ensure
          File.binwrite(ledger, recent)
        end
        File.chmod(0644, ledger)
        begin
          fixture_reject('unsafe ledger mode', "unsafe native state entry mode: #{LEDGER}") { state.reserve(3) }
        ensure
          File.chmod(0600, ledger)
        end
        alias_path = File.join(directory, 'alias')
        File.link(ledger, alias_path)
        begin
          fixture_reject('hard-linked ledger', "invalid native state file link count: #{LEDGER}") { state.reserve(3) }
        ensure
          File.unlink(alias_path)
        end
        File.rename(ledger, alias_path)
        begin
          File.symlink(alias_path, ledger)
          fixture_reject('symlink ledger', "symbolic link in native state: #{LEDGER}") { state.reserve(3) }
        ensure
          File.rename(alias_path, ledger)
        end
        File.unlink(ledger)
      end

      failure = RuntimeError.new('fixture inference failure')
      begin
        state.run(1) do
          fixture_assert(File.binread(ledger) == current, 'reservation missing before inference')
          fixture_reject('queue unlocked during inference', 'queue.lock is busy') { new(directory).with_queue_lock { } }
          raise failure
        end
      rescue RuntimeError => error
        raise unless error.equal?(failure)
      end
      fixture_reject('reservation refunded after failure', 'OpenAI reservation limit reached') { state.run(1) { } }

      state.with_queue_lock do |evidence|
        File.rename(directory, moved)
        replacement = new(directory)
        replacement.with_queue_lock do |other_evidence|
          fixture_assert(evidence.stat.ino != other_evidence.stat.ino, 'evidence descriptor rebound')
          fixture_write(ledger, recent)
        end
        fixture_reject('moved queue lost its lock', 'queue.lock is busy') { new(moved).with_queue_lock { } }
        fixture_assert(state.reserve(2), 'reservation in moved directory failed')
        fixture_assert(File.binread(File.join(moved, LEDGER)) == current + current, 'moved ledger not updated')
        fixture_assert(File.binread(ledger) == recent, 'replacement ledger changed under original lock')
      end
    ensure
      fixture_parent(parent)
      fixture_remove(root, identity)
    end
    puts 'PASS RubyNativeState'
  end

  def self.fixture_parent(path)
    # Walk from the root so no unchecked ancestor is followed.
    ancestors = [path]
    ancestors << File.dirname(ancestors.last) until ancestors.last == '/'
    ancestors.reverse_each do |ancestor|
      stat = File.lstat(ancestor)
      unless stat.directory? && (stat.uid == 0 || stat.uid == Process.euid) &&
             ((stat.mode & 0022).zero? || (stat.mode & 01000) != 0)
        raise Error, "unsafe fixture parent: #{ancestor}"
      end
    end
  end

  def self.fixture_write(path, contents)
    File.open(path, File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(contents) }
  end

  def self.fixture_remove(path, identity = nil)
    stat = File.lstat(path)
    if identity && !(stat.directory? && [stat.dev, stat.ino] == identity &&
                     stat.uid == Process.euid && (stat.mode & 07777) == 0700)
      raise Error, 'fixture root changed before cleanup'
    end

    if stat.directory?
      Dir.children(path, encoding: Encoding::BINARY).each { |name| fixture_remove(File.join(path, name)) }
      Dir.rmdir(path)
    else
      File.unlink(path)
    end
  end

  def self.fixture_assert(condition, label)
    raise Error, "fixture failed: #{label}" unless condition
  end

  def self.fixture_reject(label, expected)
    yield
  rescue Error => error
    fixture_assert(error.message == expected, "#{label}: expected #{expected.inspect}, got #{error.message.inspect}")
  else
    raise Error, "fixture failed: accepted #{label}"
  end
end
