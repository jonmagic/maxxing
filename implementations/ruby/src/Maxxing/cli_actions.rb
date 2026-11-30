module CliActions
  VERSION = 'maxxing-ruby 0.1.0'.freeze
  USAGE = 'Usage: ruby main.rb {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>|status <bare-repo>}'.freeze
  HELP_ALIASES = ['help'].freeze

  def self.status(store)
    puts "main #{NativeGit.new(store).commit}"
    0
  rescue NativeGit::Error, SystemCallError, ArgumentError
    warn 'Status unavailable: invalid or unavailable bare repository'
    1
  end
end
