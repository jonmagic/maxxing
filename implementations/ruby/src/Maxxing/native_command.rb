module NativeCommand
  Result = Struct.new(:stdout, :stderr, :status)
  Evidence = Struct.new(:stdout, :stderr, :status, :termination)
  GROUP_MARKER = 'MAXXING_NATIVE_GATE_GROUP'.freeze
  class TimeoutError < StandardError; end
  class OutputLimitError < StandardError; end

  def self.run(argv, chdir:, env:, stdin: ''.b, timeout: 10, output_limit: 1024 * 1024,
               rlimit_fsize: nil, rlimit_nproc: nil, evidence: false,
               own_group: ENV[GROUP_MARKER] != 'inherit')
    unless timeout.is_a?(Numeric) && timeout.real? && timeout.finite? && timeout > 0
      raise ArgumentError, 'timeout must be positive and finite'
    end
    unless output_limit.is_a?(Integer) && output_limit >= 0
      raise ArgumentError, 'output_limit must be a nonnegative integer'
    end
    raise ArgumentError, 'argv must not be empty' if argv.empty?

    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout.to_f
    raise ArgumentError, 'deadline must be finite' unless deadline.finite?

    endpoints = []
    status = nil
    termination = nil
    begin
      input, writer = IO.pipe
      endpoints.concat([input, writer])
      stdout, child_stdout = IO.pipe
      endpoints.concat([stdout, child_stdout])
      stderr, child_stderr = IO.pipe
      endpoints.concat([stderr, child_stderr])
      endpoints.each(&:binmode)
      options = { chdir: chdir, unsetenv_others: true, pgroup: own_group,
                  in: input, out: child_stdout, err: child_stderr }
      options[:rlimit_fsize] = rlimit_fsize unless rlimit_fsize.nil?
      options[:rlimit_nproc] = rlimit_nproc unless rlimit_nproc.nil?
      pid = Process.spawn(env, [argv.first, argv.first], *argv.drop(1), **options)
      group = pid if own_group
      [input, child_stdout, child_stderr].each(&:close)

      captures = { stdout => ''.b, stderr => ''.b }
      readers = captures.keys
      offset = 0
      remaining_output = output_limit
      writer.close if stdin.empty?
      loop do
        remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
        raise TimeoutError, 'command timed out' if remaining <= 0

        if readers.empty? && writer.closed?
          waited = Process.waitpid2(pid, Process::WNOHANG)
          if waited
            status = waited.last
            pid = nil
            break
          end
          sleep [remaining, 0.01].min
          next
        end

        ready = IO.select(readers, writer.closed? ? [] : [writer], nil, remaining)
        next unless ready

        ready[0].each do |stream|
          chunk = stream.read_nonblock([16_384, remaining_output + 1].min, exception: false)
          case chunk
          when nil
            readers.delete(stream)
            stream.close
          when :wait_readable
            next
          else
            kept = [remaining_output, chunk.bytesize].min
            captures.fetch(stream) << chunk.byteslice(0, kept)
            remaining_output -= kept
            raise OutputLimitError, 'command output limit exceeded' if kept < chunk.bytesize
          end
        end

        unless ready[1].empty?
          begin
            written = writer.write_nonblock(stdin.byteslice(offset, 16_384), exception: false)
            if written != :wait_writable
              offset += written
              writer.close if offset == stdin.bytesize
            end
          rescue Errno::EPIPE
            writer.close
          end
        end
      end
    rescue TimeoutError, OutputLimitError => error
      raise unless evidence

      termination = error.is_a?(TimeoutError) ? :timeout : :output_limit
    ensure
      begin
        # An owned group can outlive the direct child and its pipes.
        target = group ? -group : pid
        begin
          Process.kill('KILL', target) if target
        rescue Errno::ESRCH
          # The process or group already exited.
        ensure
          status = Process.waitpid2(pid).last if pid
        end
        if termination
          readers.each do |stream|
            while remaining_output.positive?
              chunk = stream.read_nonblock([16_384, remaining_output].min, exception: false)
              break unless chunk.is_a?(String)

              captures.fetch(stream) << chunk
              remaining_output -= chunk.bytesize
            end
          end
        end
      ensure
        endpoints.each { |io| io.close unless io.closed? }
      end
    end

    if evidence
      Evidence.new(captures.fetch(stdout), captures.fetch(stderr), status,
                   termination || (status.signaled? ? :signal : :exit))
    else
      Result.new(captures.fetch(stdout), captures.fetch(stderr), status)
    end
  end
end
